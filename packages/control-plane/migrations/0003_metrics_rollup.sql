-- OmniMesh D1 schema — 0003_metrics_rollup
--
-- 5-minute aggregates of the raw metrics samples. The 24h and 7d charts used
-- to scan every raw row on each poll (2,880 and 20,160 rows per request),
-- which is what pushed D1 rows-read past the free tier's 5M/day budget on
-- 2026-11-20. Reading the rollup instead cuts those scans by ~90% while
-- keeping the same chart resolution.

CREATE TABLE IF NOT EXISTS metrics_rollup (
  node_id       TEXT NOT NULL,
  bucket_ts     INTEGER NOT NULL,
  cpu           REAL,
  mem_used      REAL,
  mem_total     REAL,
  disk_read_bps REAL,
  disk_write_bps REAL,
  net_in_bps    REAL,
  net_out_bps   REAL,
  load1         REAL,
  samples       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (node_id, bucket_ts)
);

-- Backfill from whatever raw history is still retained so 24h/7d views have
-- data immediately after this migration instead of waiting for the scheduler.
INSERT OR REPLACE INTO metrics_rollup
  (node_id, bucket_ts, cpu, mem_used, mem_total, disk_read_bps, disk_write_bps,
   net_in_bps, net_out_bps, load1, samples)
SELECT node_id,
       (ts / 300000) * 300000,
       AVG(cpu), AVG(mem_used), AVG(mem_total),
       AVG(disk_read_bps), AVG(disk_write_bps),
       AVG(net_in_bps), AVG(net_out_bps), AVG(load1),
       COUNT(*)
FROM metrics
GROUP BY node_id, (ts / 300000) * 300000;
