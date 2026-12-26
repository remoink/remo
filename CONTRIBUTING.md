# Contributing to REMO

Start with the [local setup](README.md#run-locally) and [protocol notes](protocol/README.md). Keep changes focused on one behavior and describe the observed outcome, the expected outcome and the checks you ran.

- For contracts, add a Foundry test for both the valid path and the rejected case.
- For pricing, distinguish issuer data, indicative market quotes and eligible settlement references.
- For workspace changes, check mobile and desktop views with a disconnected wallet and an unavailable quote.
- For protocol compatibility, retain signed fields and test fixtures unless a migration is explicitly documented.

Run the applicable checks in the [verification guide](README.md#verify-the-implementation). Exclude secrets, private paths, live orders, certificates and generated build output. Read [Security](SECURITY.md) before sharing incident details.
