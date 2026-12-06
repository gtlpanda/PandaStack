# Harness fixes autobuild progress

Batch: HF-01..HF-05 (failed-hunt escalation, acceptance-flip evidence, install gate warning).
Contracts and frozen acceptance tests were written and verified to fail on e69468a before this run;
each passed against a throwaway prototype that was not committed.

macOS limit: hunt evidence needs Linux isolation, so HF-04 verdicts are ERROR on macOS (by contract).
