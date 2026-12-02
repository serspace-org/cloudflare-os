# Access enrollment and per-user model limits

## Decision

Use Cloudflare Access as the identity and admission boundary. Access membership remains the approval step: a superadmin reviews an access request and adds the verified identity to the Access application. Keep the existing Router protected; do not add a public OS registration endpoint or automate Access policy writes.

The public website request form only notifies the team. It does not create an OS account or grant access. With OS signups enabled, an approved Access identity is provisioned on first sign-in by the existing Access authentication path.

## User-level limits

The Admin area's Access tab assigns each existing account a model entitlement:

- an allowlist of model IDs, chosen from the models that account can run: the deployment's enabled catalog plus the account's own added models where the deployment allows user-added models;
- a maximum number of model calls per UTC day, 0 to 1,000,000;
- current daily usage, with the UTC-midnight reset time.

A user entitlement cannot re-enable a model disabled for the deployment: every call re-resolves the model and re-checks its config, so a removed or reconfigured model stops working even when its ID stays allowed. Because the user owns what the ID of a model *they* added resolves to, a model named in their policy is no longer theirs to change: `addModel`, `updateModel` and `deleteModel` refuse an ID the account's own policy allows, so an allowed ID cannot be repointed at another provider or model.

The backend enforces the entitlement at the model-execution boundary, not merely in the model picker: `UserDurableObject.consumeModelRequest()` is the single checkpoint, an atomic read-check-increment inside the user's Durable Object that rejects over-limit and off-allowlist calls before the provider is invoked. BYOK-routed requests pass through the same checkpoint and do not bypass the allowlist or the cap.

A refusal is ordinary control flow, not a failure: the checkpoint throws a `ModelEntitlementError`, which an agent turn reports as its existing `usage_limit` outcome — the same shape the optional free-tier limit uses — so a user at their cap is neither logged as an error nor reported for triage.

What consumes one unit:

- one agent turn, however many provider round-trips, in-turn compactions, or image/sub-requests it takes;
- each call a gadget makes through a language- or decision-model binding.

What is checked against the allowlist but consumes nothing:

- the automatic helper requests the user did not ask for: thread titles, gadget titles, and binding-name generation. Charging these would make the admin's number unreadable, since one message would spend several units.
- deployment-admin actions (the Admin "test model" calls), reachable only by deployment admins, whom this feature does not cap.

## Accounts and defaults

- Gated registration is opt-in per deployment, through the `DENY_NEW_ACCOUNT_MODELS` environment variable ("on" or "off", off while unset). It is an environment variable, beside `ADMINS`, so a compromised admin session cannot open registration.
- With it **on**, an account created by any sign-up path is born denied unless it is a deployment admin's: an empty allowlist and a cap of 0.
- With it **off**, which is the default, a new account is created exactly as it was before this feature: no policy, deployment defaults. This is deliberate. A deployment that does not manage per-user limits must keep creating usable accounts, so an unrecognised value for the variable also leaves registration open rather than denying every new sign-up a model they themselves added. The restriction that must fail closed is the policy, and an assigned policy does.
- Deployment admins are never capped by this feature; assigning them a policy is possible but pointless.
- Accounts that predate the feature carry no policy and stay unrestricted until an admin assigns one; nothing is migrated on deploy.
- An admin can also explicitly clear a policy back to null ("Restore legacy defaults"). Clearing leaves the account **unrestricted** — for a born-denied account there are no legacy defaults to restore, so this one confirmed, audited action grants full model access. Treat it as a grant, not as a neutral reset.
- A turn in a shared workspace is charged to the workspace owner's policy and quota, not the collaborating sender's: the workspace's model usage belongs to its owner. Binding calls are charged to the account that minted the binding.

## Authority and audit

Only deployment admins (the existing superadmin authority) can search users for entitlement management, read a policy, or change one; the server re-checks the actor inside the user's Durable Object, not only in the Admin facade. User IDs resolve to existing accounts only. Every policy change is written to the deployment admin audit log before it takes effect, and a change whose audit record cannot be written is refused. A policy reaches storage only through `assignModelEntitlement()`; there is deliberately no unaudited setter beside it.

`getUserModelEntitlement()` reports the admin's own policy and the counters it generates, and nothing the account itself authored — so, like `listUsers()`, it is not recorded. In particular it does **not** report the models a user added: those IDs and names are the user's text, and reporting them is the audited `AdminUserView.listModels()`'s job, under `inspectUser()`'s reason and access level. The policy editor therefore offers the deployment's own catalog, and shows any other already-allowed ID as text.

## Rollout

1. Merge and deploy the OS-side entitlement support while leaving website PR #25 unmerged. Set `DENY_NEW_ACCOUNT_MODELS=on` in the deployment that wants gated registration; leaving it unset changes nothing for an existing deployment.
2. In Cloudflare Zero Trust, keep the current application protected and add approved emails to its existing allow policy. Do not add an `Everyone`/bypass policy.
3. Enable signups in the OS Admin page so Access-approved users can provision on first sign-in.
4. Assign a model allowlist and daily-call cap in OS Admin before the user makes model calls.
5. Merge/deploy the website request-form PR and verify that a request reaches the review channel but does not itself grant OS access.

## Verification

Test an existing admin, an Access-approved user without an entitlement (denied by default), an entitled user, an unapproved identity, and a user at the daily cap. Verify that deployment-disabled models remain unavailable to an entitled user, that concurrent calls cannot exceed the cap, that helper requests and binding calls are each charged, and that backend workers remain private behind the Router.
