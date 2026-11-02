# Evidence: a model service's owner cannot be changed (2026-11-02)

A Unity Catalog model service runs with its owner's rights, and the creator owns it. The kit's `coding_codex` was created by the CI
service principal, which an account-wide sweep can delete (it did, on 2026-11-01). The project owner asked for the service to be owned by a
person during development and by a service principal in the final version. This file records what is and is not possible.

## Changing the owner in place: refused
| Attempt | Answer |
|---|---|
| REST `PATCH /api/2.1/unity-catalog/model-services/<name>?update_mask=owner` with `{"owner": …}`, as the owner | `owner is not yet supported on UpdateModelService.` |
| SQL `ALTER MODEL SERVICE <name> OWNER TO <principal>`, as the owner | `Securable MODEL_SERVICE:<name>'s owner can't be changed'` |

Neither attempt changed anything. The developer, who owned the catalog but not this service, could not read the service or its grants
(`Principal … does not have MANAGE on MODEL_SERVICE`), so the delete had to be run by the owning principal.

## The only route: delete and recreate as the new owner
Done on `coding_codex` at 02:30Z, the service being used only by the probes at that time.

1. Save the record: `GET /api/2.1/unity-catalog/model-services/<catalog>.<schema>.<service>` (routing, fallback, rate limits, comment) and
   the grants: `GET /api/2.1/unity-catalog/permissions/model_service/<catalog>.<schema>.<service>` (two `EXECUTE` grants, `cap-probe` and `cap-eval`).
2. Prove the create call first with a throwaway name and the same body, as the new owner, then delete the throwaway. It was accepted and
   the throwaway's owner was the caller.
3. As the current owner, `DELETE /api/2.1/unity-catalog/model-services/<catalog>.<schema>.<service>`.
4. As the new owner, `POST /api/2.1/unity-catalog/model-services?parent=schemas/<catalog>.<schema>&model_service_id=<service>` with a body of
   `{comment, config}` taken from the saved record (no `name`). Steps 3 and 4 were 3 seconds apart.
5. The new record had the same routing, fallback and two rate limits, and the new owner.

## What did and did not need fixing afterwards
- **The bundle state still matched.** The core bundle identifies a model service by its full name, so the recreated service was the same
  resource to it: `bundle plan` as the CI principal stayed `0 to add, 0 to change, 0 to delete, 15 unchanged`. No unbind or bind was needed.
- **The Terraform grants were lost with the old object.** The next plan wanted exactly the two `EXECUTE` grants back and nothing else. A
  saved plan was applied, and a second plan exited 0.
- **The service answers.** A request through the gateway returned 200 after the grants were back. (A first test with 8 output tokens
  returned a `400` from the upstream model, whose minimum is 16; that is a test-parameter error, and it did reach the model.)
- **Downtime for the probes** was at most about four minutes: the delete was at 02:30:14, the new service existed 3 seconds later, and the first
  call that reached the model came at 02:34:02, after the grants were re-applied. The other two services were untouched.

## What this means
- Owner choices are permanent for the life of the service. Create each org service as the principal that should keep it.
- Going from a person to a service principal later is the same procedure, run from the bundle: delete the person-owned service, then let the
  CI principal's deploy create it (the creator becomes the owner), then re-apply the Terraform grants.
- A service runs with its owner's rights, so one owned by a service principal that is later deleted is expected to stop working. This was
  **not observed**: the 2026-11-01 sweep happened before `coding_codex` was created, and the two Claude services were already person-owned.
  It is the risk the person-owned setup avoids during development.
- Not tested: recreating all three org services at once, and how clients behave during the gap.
