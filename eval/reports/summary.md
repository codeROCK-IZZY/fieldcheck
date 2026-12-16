# Evaluation

500 sessions per design: 3 inspectors, 60 edits, 15% of requests and 15% of responses lost.

| Design | Devices agree at the end | Fields whose latest edit was lost | Comments lost | Comments duplicated | Concurrent edits flagged |
|---|---|---|---|---|---|
| fieldcheck | 100.0% | 0 of 13804 (0.0%) | 0 of 5131 | 0 | 3257 |
| ops, no idempotency | 100.0% | 0 of 13782 (0.0%) | 0 of 5110 | 843 | 3457 |
| whole record, last save wins | 100.0% | 8746 of 13853 (63.1%) | 3414 of 5064 | 0 | 0 |
