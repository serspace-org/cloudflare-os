# Access enrollment and per-user model limits

## Decision

Use Cloudflare Access as the identity and admission boundary. Access membership remains the approval step: a superadmin reviews an access request and adds the verified identity to the Access application. Keep the existing Router protected; do not add a public OS registration endpoint or automate Access policy writes.

The public website request form only notifies the team. It does not create an OS account or grant access. With OS signups enabled, an approved Access identity is provisioned on first sign-in by the existing Access authentication path.

## User-level limits

The Admin area's Access tab assigns each existing account a model entitlement:

- an allowlist of model IDs, chosen from the models that account can run: the deployment's enabled catalog plus the account's own added models where the deployment allows user-added models;
- a maximum number of model calls per UTC day, 0 to 1,000,000;
- current daily usage, with the UTC-midnight reset time.

A user entitlement cannot re-enable a model disabled for the deployment: every charged call re-resolves the model and re-checks its config, so a removed or reconfigured model stops working even when its ID stays allowed.

The backend enforces the entitlement at the model-execution boundary, not merely in the model picker: `UserDurableObject.consumeModelRequest()` is the single checkpoint, an atomic read-check-increment inside the user's Durable Object that rejects over-limit and off-allowlist calls before the provider is invoked. BYOK-routed requests pass through the same checkpoint and do not bypass the allowlist or the cap.

What consumes one unit:

- one agent turn, however many provider round-trips, in-turn compactions, or image/sub-requests it takes;
- each automatic helper request: thread titles, gadget titles, and binding-name generation;
- each call a gadget makes through a language- or decision-model binding.

Deployment-admin actions (the Admin "test model" calls) consume nothing: they are reachable only by deployment admins, whom this feature does not cap.

## Accounts and defaults

- Accounts created by this code — every sign-up path — are born denied if the account is not a deployment admin: an empty allowlist and a cap of 0.
- Deployment admins are never capped by this feature; assigning them a policy is possible but pointless.
- Accounts that predate the feature carry no policy and stay unrestricted until an admin assigns one; nothing is migrated on deploy.
- An admin can also explicitly clear a policy back to null ("Restore legacy defaults"). Clearing leaves the account **unrestricted** — for a born-denied account there are no legacy defaults to restore, so this one confirmed, audited action grants full model access. Treat it as a grant, not as a neutral reset.
- A turn in a shared workspace is charged to the workspace owner's policy and quota, not the collaborating sender's: the workspace's model usage belongs to its owner. Binding calls are charged to the account that minted the binding.

## Authority and audit

Only deployment admins (the existing superadmin authority) can search users for entitlement management, read a policy, or change one; the server re-checks the actor inside the user's Durable Object, not only in the Admin facade. User IDs resolve to existing accounts only. Every policy change is written to the deployment admin audit log before it takes effect, and a change whose audit record cannot be written is refused.

## Rollout

1. Merge and deploy the OS-side entitlement support while leaving website PR #25 unmerged.
2. In Cloudflare Zero Trust, keep the current application protected and add approved emails to its existing allow policy. Do not add an `Everyone`/bypass policy.
3. Enable signups in the OS Admin page so Access-approved users can provision on first sign-in.
4. Assign a model allowlist and daily-call cap in OS Admin before the user makes model calls.
5. Merge/deploy the website request-form PR and verify that a request reaches the review channel but does not itself grant OS access.

## Verification

Test an existing admin, an Access-approved user without an entitlement (denied by default), an entitled user, an unapproved identity, and a user at the daily cap. Verify that deployment-disabled models remain unavailable to an entitled user, that concurrent calls cannot exceed the cap, that helper requests and binding calls are each charged, and that backend workers remain private behind the Router.
