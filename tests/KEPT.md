# Kept tests

Tests are governed: a test file stays only with evidence. (a) a real product bug it guarded (fixing commit), (b) it pins a security guard or destructive-operation block, (c) it pins an external contract other software depends on. One-time tests are discarded after use. Add a file here with its evidence or do not commit it.

| File | Class | Evidence |
| --- | --- | --- |
| src/mail/mail.test.ts | a | Devon mail index core: sqlite store, search, chunker, kind, config (explicitly requested by task, node:test) |
| src/mail/pg-store.test.ts | a | Postgres backend test, skipped unless DEVON_TEST_PG_URL set (explicitly requested) |
| src/mail/storage-setup.test.ts | b | installer storage step: an existing container is started, never recreated or removed; credentials stay masked in the transcript; SQLite and Postgres paths both covered |
| src/mail/resolve-dt.test.ts | a | mail-resolve-dt matcher cases: bracketed uuid, colon/dash, AW/Re prefixes, added +4d |
| src/mail/sync-cli.test.ts | a | mail-sync CLI: arg parsing, execute+incremental syncMail call, lock overlap guard |
| src/shared/plist.test.ts | b | pins the plist key-name guard: values with quotes, backslashes, shell metacharacters, umlauts and spaces are stored verbatim; control chars, empty and over-long names refused; uuid args validated before any read; file mode kept and no temp file left |
