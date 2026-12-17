---
name: prepare-benchmark
description: Draft one approved offline benchmark case with an independent verifier and a weak counterexample. Use during Studio case preparation.
---

# Prepare a case

Use the saved task, applicable metric names and locked success criteria exactly. Keep starter files, reference output and hidden inputs separate. Compute expected values from independent fixtures. Use a plausible weak answer that fails for the specific reason the customer cares about, such as a missing customer despite a correct grand total. Ensure empty output fails. Require evidence for each applicable check. Exercise replay and alternate inputs when the contract requires them.

Never run customer commands, contact services or install packages from a verifier. Do not turn an installation requirement into a file-existence test. If offline verification cannot represent the requested work, explain what is missing without claiming the case was built. For a correction, fix mechanical test identifiers or packaging only. Never change scoring, drop an inconvenient case or relax a requirement. An approved draft still needs independent verification.
