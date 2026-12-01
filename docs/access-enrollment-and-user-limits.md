# Access enrollment and per-user model limits

## Decision

Use Cloudflare Access as the identity and admission boundary. Access membership remains the approval step: a superadmin reviews an access request and adds the verified identity to the Access application. Keep the existing Router protected; do not add a public OS registration endpoint or automate Access policy writes.

The public website request form only notifies the team. It does not create an OS account or grant access. With OS signups enabled, an approved Access identity is provisioned on first sign-in by the existing Access authentication path.

## User-level limits

Extend the existing Admin area to manage per-user entitlements:

- allowed model IDs, selected from the deployment's enabled model catalog;
- a maximum number of model calls per UTC day;
- current daily usage, with an explicit reset time;
- an enabled/suspended state.

A newly provisioned account receives no model access until an administrator assigns an entitlement. The deployment-wide model settings remain the upper bound: a user entitlement cannot re-enable a model disabled for the deployment.

The backend must check the authenticated user's entitlement at the common model-execution boundary, not merely filter the model picker. Count calls atomically in the user's Durable Object and reject over-limit calls before invoking a provider. BYOK does not bypass the user's model allowlist or daily cap.

## Authority and audit

Only deployment admins (the existing superadmin authority) can list users for entitlement management or change entitlements. Validate user IDs against the existing user directory. Record each grant, change, suspension, and reset in the existing deployment admin audit log. Do not accept admin status or identity from the request form.

## Rollout

1. Merge and deploy the OS-side entitlement support while leaving website PR #25 unmerged.
2. In Cloudflare Zero Trust, keep the current application protected and add approved emails to its existing allow policy. Do not add an `Everyone`/bypass policy.
3. Enable signups in the OS Admin page so Access-approved users can provision on first sign-in.
4. Assign a model allowlist and daily-call cap in OS Admin before the user makes model calls.
5. Merge/deploy the website request-form PR and verify that a request reaches the review channel but does not itself grant OS access.

## Verification

Test an existing admin, an Access-approved user without an entitlement, an entitled user, an unapproved identity, and a user at the daily cap. Verify that deployment-disabled models remain unavailable, concurrent calls cannot exceed the cap, suspended users are blocked, and backend workers remain private behind the Router.
