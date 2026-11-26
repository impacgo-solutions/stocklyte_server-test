# Redis cache benchmark (local)

Generated 2026-11-25T09:34:45.787Z — 400 requests per endpoint per mode, concurrency 50.

Machine: one Windows 11 laptop running the API (single Node process), PostgreSQL 17 and Redis 8.10.3 locally. "DB statements" = statements PostgreSQL executed during the 400 requests (pg_stat_statements, track=all — includes BEGIN/COMMIT/set_config); "DB CPU s" / "API CPU s" = CPU seconds consumed by the PostgreSQL cluster / API process during the run. AFTER rows are warm-cache steady state (the first request of each key is a miss costing about the BEFORE latency).

| size | mode | endpoint | p50 ms | p95 ms | p99 ms | req/s | errors | DB statements | DB exec ms | DB CPU s | API CPU s |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1000 | BEFORE (no Redis) | dashboard summary | 212.7 | 297.1 | 1873.9 | 184 | 0 | 4000 | 985.9 | 2.7 | 2.4 |
| 1000 | BEFORE (no Redis) | predictions summary | 330.6 | 406.5 | 507.5 | 147 | 0 | 2000 | 16463.8 | 3.7 | 3.8 |
| 1000 | BEFORE (no Redis) | transactions summary | 99.8 | 138.6 | 170.5 | 484 | 0 | 3200 | 1669.9 | 2.3 | 1 |
| 1000 | BEFORE (no Redis) | report by category | 139.2 | 168.2 | 213.5 | 351 | 0 | 2000 | 3212.8 | 3.4 | 1.3 |
| 1000 | BEFORE (no Redis) | report by location | 147.9 | 203.4 | 211 | 330 | 0 | 2000 | 366.1 | 0.7 | 1.3 |
| 1000 | BEFORE (no Redis) | categories (dropdown) | 93.1 | 113.4 | 143.2 | 531 | 0 | 2000 | 27.2 | 0.2 | 0.9 |
| 1000 | BEFORE (no Redis) | locations (dropdown) | 83.6 | 109.3 | 135.1 | 600 | 0 | 2000 | 22.6 | 0.5 | 0.7 |
| 1000 | AFTER (Redis, pool 1) | dashboard summary | 86.9 | 118 | 119.6 | 553 | 0 | 0 | 0.8 | 0 | 0.9 |
| 1000 | AFTER (Redis, pool 1) | predictions summary | 78 | 96.6 | 101.7 | 614 | 0 | 0 | 0.9 | 0 | 0.8 |
| 1000 | AFTER (Redis, pool 1) | transactions summary | 79.5 | 88.7 | 90 | 617 | 0 | 0 | 0.9 | 0 | 0.6 |
| 1000 | AFTER (Redis, pool 1) | report by category | 77.9 | 110.6 | 113.8 | 599 | 0 | 0 | 1.1 | 0 | 0.8 |
| 1000 | AFTER (Redis, pool 1) | report by location | 65.9 | 83.3 | 97.3 | 744 | 0 | 0 | 1 | 0 | 0.6 |
| 1000 | AFTER (Redis, pool 1) | categories (dropdown) | 80.8 | 102.9 | 104.1 | 606 | 0 | 0 | 0.8 | 0 | 0.7 |
| 1000 | AFTER (Redis, pool 1) | locations (dropdown) | 66.7 | 91.7 | 94.3 | 715 | 0 | 0 | 1.4 | 0 | 0.6 |
| 1000 | AFTER (Redis, pool 4) | dashboard summary | 91.6 | 122.9 | 126.6 | 520 | 0 | 0 | 0.9 | 0 | 0.9 |
| 1000 | AFTER (Redis, pool 4) | predictions summary | 84.5 | 103.3 | 120.4 | 576 | 0 | 0 | 1.1 | 0 | 0.9 |
| 1000 | AFTER (Redis, pool 4) | transactions summary | 78.1 | 128 | 131.5 | 592 | 0 | 0 | 0.9 | 0 | 1 |
| 1000 | AFTER (Redis, pool 4) | report by category | 77.3 | 94.7 | 96.4 | 620 | 0 | 0 | 1.4 | 0 | 0.8 |
| 1000 | AFTER (Redis, pool 4) | report by location | 70 | 89 | 93.6 | 718 | 0 | 0 | 0.8 | 0 | 0.6 |
| 1000 | AFTER (Redis, pool 4) | categories (dropdown) | 86.8 | 347.7 | 349.1 | 428 | 0 | 1 | 0.8 | 0.1 | 0.8 |
| 1000 | AFTER (Redis, pool 4) | locations (dropdown) | 67.9 | 86.5 | 91.1 | 744 | 0 | 0 | 1.2 | 0 | 0.5 |
| 10000 | BEFORE (no Redis) | dashboard summary | 1241.7 | 1432.8 | 2826.2 | 39 | 0 | 4000 | 22899.4 | 8.1 | 12.1 |
| 10000 | BEFORE (no Redis) | predictions summary | 2363.4 | 2958.4 | 3030.7 | 21 | 0 | 2000 | 243145.9 | 25.4 | 23.6 |
| 10000 | BEFORE (no Redis) | transactions summary | 195 | 240.5 | 310 | 241 | 0 | 3200 | 19208.4 | 18.8 | 1.2 |
| 10000 | BEFORE (no Redis) | report by category | 631 | 817.7 | 857.1 | 76 | 0 | 2000 | 38940.7 | 32.3 | 5.9 |
| 10000 | BEFORE (no Redis) | report by location | 623.4 | 677.1 | 694.2 | 80 | 0 | 2000 | 25212.4 | 2.9 | 5.1 |
| 10000 | BEFORE (no Redis) | categories (dropdown) | 109.1 | 181.4 | 216.6 | 433 | 0 | 2000 | 27.3 | 0.3 | 1.1 |
| 10000 | BEFORE (no Redis) | locations (dropdown) | 91 | 113.3 | 139.7 | 554 | 0 | 2000 | 23 | 0.5 | 0.8 |
| 10000 | AFTER (Redis, pool 1) | dashboard summary | 85 | 114.5 | 116.1 | 560 | 0 | 0 | 1.2 | 0 | 0.9 |
| 10000 | AFTER (Redis, pool 1) | predictions summary | 85.1 | 106.6 | 109.1 | 581 | 0 | 0 | 1.2 | 0 | 0.7 |
| 10000 | AFTER (Redis, pool 1) | transactions summary | 79.6 | 100.8 | 102.6 | 598 | 0 | 0 | 1.3 | 0 | 0.8 |
| 10000 | AFTER (Redis, pool 1) | report by category | 92.8 | 107.1 | 107.5 | 568 | 0 | 0 | 2.1 | 0 | 0.8 |
| 10000 | AFTER (Redis, pool 1) | report by location | 64.4 | 98.8 | 122.4 | 740 | 0 | 0 | 3.9 | 0 | 0.5 |
| 10000 | AFTER (Redis, pool 1) | categories (dropdown) | 82.3 | 111.7 | 127.3 | 588 | 0 | 0 | 2.6 | 0 | 1 |
| 10000 | AFTER (Redis, pool 1) | locations (dropdown) | 72.1 | 94.4 | 122.7 | 690 | 0 | 0 | 1.4 | 0 | 0.6 |
| 10000 | AFTER (Redis, pool 4) | dashboard summary | 93.9 | 143.4 | 144.3 | 517 | 0 | 0 | 1.2 | 0 | 1 |
| 10000 | AFTER (Redis, pool 4) | predictions summary | 87.9 | 99.6 | 102.5 | 569 | 0 | 0 | 1.3 | 0 | 0.9 |
| 10000 | AFTER (Redis, pool 4) | transactions summary | 75.2 | 100.8 | 102.5 | 655 | 0 | 0 | 1.3 | 0 | 0.8 |
| 10000 | AFTER (Redis, pool 4) | report by category | 72.5 | 85.1 | 86.1 | 672 | 0 | 0 | 1.4 | 0 | 0.7 |
| 10000 | AFTER (Redis, pool 4) | report by location | 71.9 | 313.3 | 342 | 505 | 0 | 1 | 1.7 | 0 | 0.5 |
| 10000 | AFTER (Redis, pool 4) | categories (dropdown) | 86.3 | 104.7 | 106.2 | 569 | 0 | 0 | 1.3 | 0 | 1 |
| 10000 | AFTER (Redis, pool 4) | locations (dropdown) | 73 | 91.6 | 108 | 691 | 0 | 0 | 1.9 | 0 | 0.7 |
| 100000 | BEFORE (no Redis) | dashboard summary | 11084.5 | 12475.1 | 13578.3 | 4 | 0 | 4000 | 679395.7 | 73.6 | 104 |
| 100000 | BEFORE (no Redis) | predictions summary | 24382.8 | 31852.8 | 33063.8 | 2 | 0 | 2000 | 3367905.4 | 310.9 | 252.4 |
| 100000 | BEFORE (no Redis) | transactions summary | 2638 | 4418.6 | 5222 | 16 | 0 | 3200 | 472120.2 | 328.9 | 2.1 |
| 100000 | BEFORE (no Redis) | report by category | 7775.9 | 8551.9 | 8952 | 7 | 0 | 2000 | 882470.4 | 402.4 | 75.6 |
| 100000 | BEFORE (no Redis) | report by location | 5588.5 | 6155.4 | 6371.2 | 9 | 0 | 2000 | 392774.2 | 23.8 | 55.2 |
| 100000 | BEFORE (no Redis) | categories (dropdown) | 103.3 | 132.3 | 157.2 | 471 | 0 | 2000 | 30.2 | 0.4 | 1 |
| 100000 | BEFORE (no Redis) | locations (dropdown) | 83.3 | 104.7 | 133 | 601 | 0 | 2000 | 25.4 | 0.3 | 0.7 |
| 100000 | AFTER (Redis, pool 1) | dashboard summary | 85.7 | 113.5 | 131.6 | 564 | 0 | 0 | 1.9 | 0 | 0.9 |
| 100000 | AFTER (Redis, pool 1) | predictions summary | 88.9 | 106.8 | 107 | 593 | 0 | 0 | 2 | 0 | 0.8 |
| 100000 | AFTER (Redis, pool 1) | transactions summary | 75.2 | 87.7 | 91.2 | 673 | 0 | 0 | 1.9 | 0 | 0.7 |
| 100000 | AFTER (Redis, pool 1) | report by category | 76.2 | 102 | 102.4 | 639 | 0 | 0 | 3.5 | 0 | 0.8 |
| 100000 | AFTER (Redis, pool 1) | report by location | 67.3 | 86.1 | 117.2 | 735 | 0 | 0 | 2 | 0 | 0.5 |
| 100000 | AFTER (Redis, pool 1) | categories (dropdown) | 76 | 91.5 | 106.1 | 665 | 0 | 0 | 1.8 | 0 | 0.7 |
| 100000 | AFTER (Redis, pool 1) | locations (dropdown) | 68.7 | 79.1 | 82.7 | 769 | 0 | 0 | 2 | 0 | 0.5 |
| 100000 | AFTER (Redis, pool 4) | dashboard summary | 89.4 | 104.8 | 109.4 | 559 | 0 | 0 | 1.9 | 0 | 1 |
| 100000 | AFTER (Redis, pool 4) | predictions summary | 82.9 | 127.8 | 130.6 | 572 | 0 | 0 | 2.2 | 0 | 1 |
| 100000 | AFTER (Redis, pool 4) | transactions summary | 76.4 | 83.6 | 85.5 | 645 | 0 | 0 | 1.8 | 0 | 0.7 |
| 100000 | AFTER (Redis, pool 4) | report by category | 75.9 | 88.3 | 93.9 | 648 | 0 | 0 | 2 | 0 | 0.7 |
| 100000 | AFTER (Redis, pool 4) | report by location | 65.9 | 97.4 | 104.3 | 745 | 0 | 0 | 1.9 | 0 | 0.5 |
| 100000 | AFTER (Redis, pool 4) | categories (dropdown) | 88.8 | 269.6 | 270.9 | 452 | 0 | 1 | 1.9 | 0 | 0.9 |
| 100000 | AFTER (Redis, pool 4) | locations (dropdown) | 73.4 | 94.5 | 105.9 | 681 | 0 | 0 | 2 | 0 | 0.7 |

| size | mode | API hit ratio | hits | misses | Redis keyspace hits | misses | Redis memory | keys |
|---|---|---:|---:|---:|---:|---:|---|---:|
| 1000 | AFTER (Redis, pool 1) | 0.999 | 5633 | 8 | 11200 | 0 | 1.05M | 28 |
| 1000 | AFTER (Redis, pool 4) | 1 | 5590 | 2 | 11150 | 50 | 1.05M | 27 |
| 10000 | AFTER (Redis, pool 1) | 0.999 | 5633 | 8 | 11200 | 0 | 1.06M | 34 |
| 10000 | AFTER (Redis, pool 4) | 1 | 5590 | 2 | 11150 | 50 | 1.07M | 34 |
| 100000 | AFTER (Redis, pool 1) | 0.999 | 5633 | 8 | 11200 | 0 | 1.03M | 31 |
| 100000 | AFTER (Redis, pool 4) | 1 | 5590 | 2 | 11150 | 50 | 1.04M | 31 |
