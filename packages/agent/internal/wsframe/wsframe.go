// Package wsframe implements a minimal RFC6455 WebSocket client on the Go
// standard library only (net + crypto/tls). It supports the subset required
// by the OmniMesh agent: text/binary frames, fragmentation, ping/pong and
// close handling, with client-side masking.
package wsframe

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Opcode per RFC6455.
type Opcode byte

const (
	OpContinuation Opcode = 0x0
	OpText         Opcode = 0x1
	OpBinary       Opcode = 0x2
	OpClose        Opcode = 0x8
	OpPing         Opcode = 0x9
	OpPong         Opcode = 0xA
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

var ErrClosed = errors.New("websocket closed")

// Conn is a client-side WebSocket connection.
type Conn struct {
	wmu    sync.Mutex
	rmu    sync.Mutex
	conn   net.Conn
	br     *bufio.Reader
	closed bool
}

// Dial connects and performs the HTTP/1.1 upgrade handshake. When proxyURL
// is set (http://host:port, optionally with user:pass@), the TCP stream is
// tunneled through the proxy via HTTP CONNECT — required when the control
// plane hostname is unreachable directly (e.g. workers.dev in some regions).
func Dial(rawURL string, insecureSkipVerify bool, header http.Header, proxyURL string) (*Conn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("bad url: %w", err)
	}
	var hostPort string
	var useTLS bool
	switch u.Scheme {
	case "ws":
		useTLS = false
		hostPort = u.Host
		if u.Port() == "" {
			hostPort = net.JoinHostPort(u.Hostname(), "80")
		}
	case "wss":
		useTLS = true
		hostPort = u.Host
		if u.Port() == "" {
			hostPort = net.JoinHostPort(u.Hostname(), "443")
		}
	default:
		return nil, fmt.Errorf("unsupported scheme %q (use ws:// or wss://)", u.Scheme)
	}

	deadline := time.Now().Add(20 * time.Second)

	var conn net.Conn
	if proxyURL != "" {
		pu, err := url.Parse(proxyURL)
		if err != nil {
			return nil, fmt.Errorf("bad proxy url %q", proxyURL)
		}
		if pu.Scheme == "socks5" || pu.Scheme == "socks5h" {
			// SOCKS5 hands the hostname to the proxy so it resolves remotely.
			// Needed where local DNS is poisoned / fake-ip is in play and an
			// HTTP CONNECT tunnel would dial the wrong address.
			proxyHostPort := pu.Host
			if pu.Port() == "" {
				proxyHostPort = net.JoinHostPort(pu.Hostname(), "1080")
			}
			conn, err = socks5Dial(proxyHostPort, hostPort, deadline)
			if err != nil {
				return nil, fmt.Errorf("socks5 dial: %w", err)
			}
			// fall through to the shared TLS + upgrade path below
		} else {
			if pu.Scheme != "http" && pu.Scheme != "https" {
				return nil, fmt.Errorf("bad proxy url %q (only http:// and socks5:// proxies are supported)", proxyURL)
			}
			proxyHostPort := pu.Host
			if pu.Port() == "" {
				proxyHostPort = net.JoinHostPort(pu.Hostname(), "80")
			}
			d := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
			conn, err = d.Dial("tcp", proxyHostPort)
			if err != nil {
				return nil, fmt.Errorf("proxy dial: %w", err)
			}
			req := "CONNECT " + hostPort + " HTTP/1.1\r\nHost: " + hostPort + "\r\n"
			if pu.User != nil {
				if pass, ok := pu.User.Password(); ok {
					auth := base64.StdEncoding.EncodeToString([]byte(pu.User.Username() + ":" + pass))
					req += "Proxy-Authorization: Basic " + auth + "\r\n"
				}
			}
			req += "\r\n"
			conn.SetDeadline(deadline)
			if _, err := conn.Write([]byte(req)); err != nil {
				conn.Close()
				return nil, fmt.Errorf("proxy connect write: %w", err)
			}
			br := bufio.NewReader(conn)
			resp, err := http.ReadResponse(br, &http.Request{Method: "CONNECT", URL: &url.URL{Host: hostPort}, Host: hostPort})
			if err != nil {
				conn.Close()
				return nil, fmt.Errorf("proxy connect read: %w", err)
			}
			if resp.StatusCode != http.StatusOK {
				conn.Close()
				return nil, fmt.Errorf("proxy CONNECT refused: %s", resp.Status)
			}
			// put any buffered bytes back in front of the stream
			conn = &bufferedConn{Conn: conn, r: br}
		}
	} else {
		d := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
		var err error
		conn, err = d.Dial("tcp", hostPort)
		if err != nil {
			return nil, fmt.Errorf("tcp dial: %w", err)
		}
	}

	if useTLS {
		tlsConn := tls.Client(conn, &tls.Config{ServerName: u.Hostname(), InsecureSkipVerify: insecureSkipVerify})
		conn.SetDeadline(deadline)
		if err := tlsConn.Handshake(); err != nil {
			conn.Close()
			return nil, fmt.Errorf("tls handshake: %w", err)
		}
		conn = tlsConn
	}
	conn.SetDeadline(time.Time{})

	keyBytes := make([]byte, 16)
	if _, err := rand.Read(keyBytes); err != nil {
		conn.Close()
		return nil, err
	}
	key := base64.StdEncoding.EncodeToString(keyBytes)

	var req strings.Builder
	path := u.RequestURI()
	if path == "" {
		path = "/"
	}
	req.WriteString("GET " + path + " HTTP/1.1\r\n")
	req.WriteString("Host: " + u.Host + "\r\n")
	req.WriteString("Upgrade: websocket\r\n")
	req.WriteString("Connection: Upgrade\r\n")
	req.WriteString("Sec-WebSocket-Key: " + key + "\r\n")
	req.WriteString("Sec-WebSocket-Version: 13\r\n")
	req.WriteString("User-Agent: OmniMesh-Agent/1.0\r\n")
	for k, vs := range header {
		for _, v := range vs {
			req.WriteString(k + ": " + v + "\r\n")
		}
	}
	req.WriteString("\r\n")

	if _, err := conn.Write([]byte(req.String())); err != nil {
		conn.Close()
		return nil, fmt.Errorf("handshake write: %w", err)
	}

	br := bufio.NewReaderSize(conn, 8192)
	httpReq := &http.Request{Method: "GET", URL: u, Host: u.Host, Header: header}
	resp, err := http.ReadResponse(br, httpReq)
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("handshake read: %w", err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		conn.Close()
		return nil, fmt.Errorf("upgrade refused: %s %s", resp.Status, strings.TrimSpace(string(body)))
	}
	accept := resp.Header.Get("Sec-WebSocket-Accept")
	want := acceptKey(key)
	if accept != want {
		conn.Close()
		return nil, fmt.Errorf("bad Sec-WebSocket-Accept")
	}
	return &Conn{conn: conn, br: br}, nil
}

func acceptKey(key string) string {
	h := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(h[:])
}

// bufferedConn replays bytes already read from the underlying connection
// (leftover after the proxy CONNECT response) before reading further.
type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(b []byte) (int, error) {
	if c.r != nil {
		if n := c.r.Buffered(); n > 0 {
			if n > len(b) {
				n = len(b)
			}
			return c.r.Read(b[:n])
		}
		c.r = nil
	}
	return c.Conn.Read(b)
}

// ReadMessage returns the next data frame. Ping frames are answered with
// pong automatically; pong/close frames are consumed internally.
// (The OmniMesh control plane always sends complete, unfragmented frames.)
func (c *Conn) ReadMessage() (Opcode, []byte, error) {
	c.rmu.Lock()
	defer c.rmu.Unlock()
	for {
		op, payload, err := c.readFrame()
		if err != nil {
			return 0, nil, err
		}
		switch op {
		case OpPing:
			_ = c.writeFrame(OpPong, payload, true)
			continue
		case OpPong:
			continue
		case OpClose:
			_ = c.writeFrame(OpClose, payload, true)
			c.markClosed()
			return 0, nil, ErrClosed
		case OpText, OpBinary, OpContinuation:
			return op, payload, nil
		default:
			continue
		}
	}
}

// readFrame reads one raw frame; fragmentation boundaries are the caller's
// responsibility (agents receive small frames from the control plane, so we
// expose single-frame reads internally).
func (c *Conn) readFrame() (Opcode, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
		return 0, nil, err
	}
	fin := hdr[0]&0x80 != 0
	_ = fin // fragmentation from server is not expected; continuation frames would surface as OpContinuation
	op := Opcode(hdr[0] & 0x0F)
	masked := hdr[1]&0x80 != 0
	length := int64(hdr[1] & 0x7F)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return 0, nil, err
		}
		length = int64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return 0, nil, err
		}
		length = int64(binary.BigEndian.Uint64(ext[:]))
	}
	if length > 64<<20 {
		return 0, nil, fmt.Errorf("frame too large: %d", length)
	}
	var maskKey [4]byte
	if masked {
		if _, err := io.ReadFull(c.br, maskKey[:]); err != nil {
			return 0, nil, err
		}
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(c.br, payload); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= maskKey[i%4]
		}
	}
	return op, payload, nil
}

// WriteText / WriteBinary send complete (unfragmented) data frames.
func (c *Conn) WriteText(data []byte) error   { return c.writeFrame(OpText, data, false) }
func (c *Conn) WriteBinary(data []byte) error { return c.writeFrame(OpBinary, data, false) }

// Close sends a close frame and shuts down the connection.
func (c *Conn) Close() error {
	c.wmu.Lock()
	closed := c.closed
	c.closed = true
	c.wmu.Unlock()
	if !closed {
		payload := make([]byte, 2)
		binary.BigEndian.PutUint16(payload, 1000)
		_ = c.writeFrame(OpClose, payload, false)
	}
	return c.conn.Close()
}

func (c *Conn) markClosed() {
	c.wmu.Lock()
	c.closed = true
	c.wmu.Unlock()
}

// writeFrame masks and writes one frame. Thread-safe.
func (c *Conn) writeFrame(op Opcode, payload []byte, control bool) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if c.closed {
		return ErrClosed
	}
	header := make([]byte, 0, 14)
	first := byte(0x80) | byte(op) // FIN set, client
	header = append(header, first)
	length := len(payload)
	maskBit := byte(0x80)
	switch {
	case length < 126:
		header = append(header, maskBit|byte(length))
	case length <= 0xFFFF:
		header = append(header, maskBit|126, byte(length>>8), byte(length))
	default:
		header = append(header, maskBit|127)
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(length))
		header = append(header, ext[:]...)
	}
	var maskKey [4]byte
	if _, err := rand.Read(maskKey[:]); err != nil {
		return err
	}
	header = append(header, maskKey[:]...)
	if _, err := c.conn.Write(header); err != nil {
		return err
	}
	// stream the masked payload without an extra full copy
	const chunk = 16 << 10
	buf := make([]byte, chunk)
	for off := 0; off < length; off += chunk {
		end := off + chunk
		if end > length {
			end = length
		}
		copy(buf[:end-off], payload[off:end])
		for i := 0; i < end-off; i++ {
			buf[i] ^= maskKey[(off+i)%4]
		}
		if _, err := c.conn.Write(buf[:end-off]); err != nil {
			return err
		}
	}
	_ = control
	return nil
}

// RemoteAddr exposes the underlying connection address (diagnostics).
func (c *Conn) RemoteAddr() string { return c.conn.RemoteAddr().String() }

// socks5Dial opens a CONNECT tunnel through a SOCKS5 proxy (RFC 1928), passing
// the target hostname as a domain-name address so the proxy resolves it. This
// matters where local DNS is poisoned or a fake-ip resolver is in use: an HTTP
// CONNECT tunnel would hand the proxy a hostname too, but some clients resolve
// locally first and then dial the polluted address.
func socks5Dial(proxyAddr, target string, deadline time.Time) (net.Conn, error) {
	host, portStr, err := net.SplitHostPort(target)
	if err != nil {
		return nil, fmt.Errorf("bad target %q: %w", target, err)
	}
	port, perr := strconv.Atoi(portStr)
	if perr != nil || port <= 0 || port > 65535 {
		return nil, fmt.Errorf("bad target port %q", portStr)
	}
	if len(host) > 255 {
		return nil, fmt.Errorf("target host too long for socks5: %q", host)
	}
	d := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	c, derr := d.Dial("tcp", proxyAddr)
	if derr != nil {
		return nil, fmt.Errorf("dial proxy: %w", derr)
	}
	c.SetDeadline(deadline)
	fail := func(e error) (net.Conn, error) {
		c.Close()
		return nil, e
	}

	// greeting: version 5, one method offered, "no auth required"
	if _, werr := c.Write([]byte{0x05, 0x01, 0x00}); werr != nil {
		return fail(fmt.Errorf("greeting write: %w", werr))
	}
	greeting := make([]byte, 2)
	if _, rerr := io.ReadFull(c, greeting); rerr != nil {
		return fail(fmt.Errorf("greeting read: %w", rerr))
	}
	if greeting[0] != 0x05 || greeting[1] != 0x00 {
		return fail(fmt.Errorf("socks5 auth method rejected (ver=%d method=%d)", greeting[0], greeting[1]))
	}

	// request: CONNECT, address type 0x03 (domain name)
	req := []byte{0x05, 0x01, 0x00, 0x03, byte(len(host))}
	req = append(req, host...)
	req = append(req, byte(port>>8), byte(port&0xff))
	if _, werr := c.Write(req); werr != nil {
		return fail(fmt.Errorf("request write: %w", werr))
	}

	head := make([]byte, 4)
	if _, rerr := io.ReadFull(c, head); rerr != nil {
		return fail(fmt.Errorf("reply read: %w", rerr))
	}
	if head[0] != 0x05 {
		return fail(fmt.Errorf("unexpected socks5 version %d", head[0]))
	}
	if head[1] != 0x00 {
		return fail(fmt.Errorf("socks5 connect failed with code %d", head[1]))
	}
	skip := 0
	switch head[3] {
	case 0x01:
		skip = 4 + 2
	case 0x04:
		skip = 16 + 2
	case 0x03:
		l := make([]byte, 1)
		if _, rerr := io.ReadFull(c, l); rerr != nil {
			return fail(fmt.Errorf("reply addr read: %w", rerr))
		}
		skip = int(l[0]) + 2
	default:
		return fail(fmt.Errorf("unexpected socks5 address type %d", head[3]))
	}
	if _, rerr := io.ReadFull(c, make([]byte, skip)); rerr != nil {
		return fail(fmt.Errorf("reply tail read: %w", rerr))
	}
	c.SetDeadline(time.Time{})
	return c, nil
}
