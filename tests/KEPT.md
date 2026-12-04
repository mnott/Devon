# Kept tests

Tests are governed: a test file stays only with evidence. (a) a real product bug it guarded (fixing commit), (b) it pins a security guard or destructive-operation block, (c) it pins an external contract other software depends on. One-time tests are discarded after use. Add a file here with its evidence or do not commit it.

| File | Class | Evidence |
| --- | --- | --- |
| src/mail/storage-setup.test.ts | b | pins installer safety: password never printed, config 0600, docker never deletes, exact docker commands |
| src/mail/migrate-rolodex.test.ts | b | pins migration safety: dry-run writes nothing, vectors kept only for matching model, mail_person never copied |
