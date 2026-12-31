# Reader invitations through an iOS App Clip

**Phases 1–6 implemented · Verified on Linux · Apple / macOS / deployment steps pending** — [Interactive proposal](../../design/invite-journey/index.html) · [Product requirements](../design/product-requirements.md#104-invitations)

The Reader should open Storytime for the first time on the same iPhone and see the correct pending invitation before ordinary onboarding. They should never need to return to Messages on the successful path. Acceptance happens in the full app. The Clip can check and save an invitation without granting access.

All six phases are implemented in code:
- **Phase 1 & 3 (Native App Clip & Expo plugin):** `apps/app/plugins/with-reader-clip.cjs` and `apps/app/native/ReaderClip/` build the production SwiftUI `ReaderClip` target (`ReaderClipApp.swift`, `ReaderClipInvocation.swift`, `ReaderClipKeychainPayload.swift`), validating exact HTTPS `/invite#token=<64 hex>` URLs, checking `POST /api/invite-preview`, saving a device-only Keychain payload with read-back confirmation, and presenting StoreKit `SKOverlay`. Enable the Clip target during native builds with `EXPO_PUBLIC_READER_CLIP=on` once Apple Developer provisioning is configured.
- **Phase 2 (Link routing):** `web/links/.well-known/apple-app-site-association` registers `appclips` (`T2TFJL5T26.com.alipeace.familystory.ReaderClip`) and `applinks` for `/invite` and `/auth/callback`; `web/links/functions/invite.ts` and `web/links/invite/index.html` provide the app-only installation and recovery landing page; `apps/app/src/app/invite.tsx` handles installed-app Universal Links and custom-scheme `/invite#token=…` links without placing tokens in route params.
- **Phase 4 (Full-app launch & Keychain handoff):** `apps/app/modules/reader-clip-handoff/` (`ReaderClipHandoffModule.swift`, `HandoffKeychainLogic.swift`) and `apps/app/src/auth/reader-clip-handoff.ts` serialize import after startup pending-invitation cleanup in `apps/app/src/app/_layout.tsx`, persisting to SecureStore first, compare-and-deleting the matching Keychain item second, and navigating internally to `/auth/callback`.
- **Phase 5 (Authenticate & accept):** `apps/app/src/auth/pending-invitation.ts` and `apps/app/src/app/auth/callback.tsx` display the signed-in account with a **Use a different account** switch on confirmation, and support an explicit opt-in bound acceptance intent (`matchesBoundAcceptanceIntent`) cancelled on account change, replacement, expiry, or sign-out.
- **Phase 6 (Safe rollout & rollback):** `supabase/functions/reader-invitations/handler.ts` (`createInvitationLink`) accepts both `/auth/callback` and `/invite` via `READER_INVITATION_REDIRECT_URL`, allowing zero-downtime switchover to `/invite` after device testing and instant rollback to `/auth/callback` while both receivers stay active.

## Run the automated checks

From `apps/app` with dependencies and a Swift toolchain installed, run the following command.

```sh
bash scripts/verify-reader-clip.sh
node scripts/test-reader-clip-handoff.mjs
node scripts/test-auth-redirect.mjs
node scripts/test-pending-invitation.mjs
```

The script applies the plugin twice to the Expo SDK’s bundled iOS project, reads the generated project back, checks target membership, embedding, entitlements, scheme and opt-in guards, parses Swift in both Debug and Release modes, and exercises URL validation, preview parsing, Keychain payload encoding/TTL, compare-and-delete acknowledgement, and interruption recovery with synthetic storage. It does not sign an app or exercise Apple Keychain on physical hardware.

### Signed development check

Use an isolated development checkout with no generated iOS project, a synthetic device and explicit native-build authorization. Keep the production gate closed. Use a Debug configuration, with the same flag during generation and Metro startup. Normal builds leave the flag unset. Do not reuse a probe-generated iOS directory for a release build.

```sh
EXPO_NO_DOTENV=1 EXPO_PUBLIC_READER_CLIP_PROBE=on pnpm exec expo prebuild --platform ios
EXPO_NO_DOTENV=1 EXPO_PUBLIC_READER_CLIP_PROBE=on pnpm exec expo start --dev-client
```

1. Open the generated Storytime workspace in Xcode. Select the same development team for Storytime and ReaderClip. Confirm that the two signing profiles allow associated domains and identify the corresponding parent and Clip. The generated ReaderClip scheme supplies the synthetic invocation through `_XCAppClipURL`.
2. Build the Debug device pair. Verify the signed product with `python3 scripts/verify-reader-clip-signing.py /path/to/Storytime.app`. The script checks signatures, the embedded app, the associated domain and both directions of the parent relationship. Provisioning or signing failures block the device test.
3. Start with the full app absent. Launch the ReaderClip scheme. Expect **Test link verified**. Clear prior test data before each run, then choose **Save test invitation**. Stop the Clip after the saved confirmation.
4. Install the corresponding full Debug app on the same phone without reopening the link. Launch Storytime from the Home Screen with Metro available. Only **New handoff verified** counts as a fresh import. Quit and relaunch. Expect **Previous receipt found**. Tap **Reset test**, then **Check again**. Expect **No marker or receipt found**.
5. Repeat without saving, after a delay, and with the fragment removed from the scheme. Invalid input must not enable saving. Reset before uninstalling between cases because Keychain data may survive reinstall. A retry, an existing receipt or a missing native module is not evidence of a fresh handoff.

The preset URL bypasses discovery. Real Messages testing separately requires a configured App Clip experience and domain association. Until that test proves that the URL fragment survives, keep the production link generator unchanged. The Debug-only scheme cannot be used for a TestFlight or App Store test. The phase 1 probe intentionally fails compilation in Release if left in a generated project.

## First milestone — prove the handoff with a synthetic invitation

Build the smallest signed SwiftUI Clip and corresponding app pair that can answer the following questions. Use a synthetic marker and a local check before integrating accounts. Native builds require Jake’s explicit request. A JavaScript update cannot add a Clip.

1. Can the Clip receive an HTTPS invitation from Messages with its entire private fragment intact? Test a real invocation separately from a preset test URL. Compare the marker in memory and record only pass or fail. Test duplicate, malformed and absent fragments too.
2. Can the Clip save a device-only Keychain item, then can the corresponding full app read it after installation on that iPhone? Close the Clip, install, launch from the Home Screen and check the marker before onboarding. Repeat with a delayed install, missing item and reinstall.
3. Can the app persist the imported invitation, consume the Clip item and recover from termination between those operations without replaying an older invitation?

**Stop condition.** If the real invocation loses the fragment, keep issuing existing links. Investigate a separately reviewed handoff before rollout. Never place a bearer token in a path, query, analytics event, clipboard or log. If the device cannot read the item, offer recovery without claiming the invitation expired.

[Apple documents Keychain access from iOS 15.4](https://developer.apple.com/documentation/appclip/sharing-data-between-your-app-clip-and-your-full-app). Check the app’s actual deployment target and signed entitlements. [TestFlight preset experiences](https://developer.apple.com/help/app-store-connect/test-a-beta-version/test-an-app-clip-experience/) can test handling but cannot establish real Messages discovery or App Store installation behavior.

## Implementation sequence

| Work | Files and behavior | Evidence before moving on |
| --- | --- | --- |
| 1. Native pair | Register an idempotent Expo config plugin from `apps/app/app.config.ts`. Generate a minimal SwiftUI App Clip target, embed it, configure both bundle IDs, parent relationship, signing and associated domains. Model the bridge on `apps/app/modules/story-media-backup`. Keep the Clip independent of the Expo runtime. | Two clean generations produce one target each. Inspect signed entitlements on both products and run the first milestone. |
| 2. Link routing | Add a dedicated HTTPS `/invite` route on the association host. Configure `appclips:story.peaces.lol` for both targets, retain the app’s existing Universal Links, update `web/links/.well-known/apple-app-site-association` and register the matching App Store Connect experience. Leave authentication on `/auth/callback` and support outstanding legacy invitations. | Installed app opens directly. Unsupported contexts offer installation and recovery only. A sign-in email never opens the Clip. Verify old links for the full seven-day issuance window. |
| 3. Check and save | Accept only the exact trusted origin and route with one fragment token of 64 lowercase hex characters. Reject mixed credentials and duplicates. Use the existing `reader-invitation-preview` POST. Offer Save invitation, confirm only after successful device-only Keychain storage, then offer installation via StoreKit. | No family details, account creation or membership before acceptance. Offline and write failures offer retry. A revoked invitation cannot be saved as valid. |
| 4. Full app launch | In `apps/app/src/app/_layout.tsx`, serialize import after pending cleanup and before onboarding. Honor current auth callbacks, newer explicit links, sign-out epochs and the Readers flag. Import through `src/auth/pending-invitation.ts` and the native storage adapter. Persist first, acknowledge the matching Clip item second, then navigate internally to `src/app/auth/callback.tsx` without a token in route parameters. | Termination at each boundary resumes the correct invitation. A failed write preserves the source. A stale import never overrides an explicit link, restores a signed-out session or restarts a completed invitation. |
| 5. Authenticate and accept | Reuse the existing verified session and acceptance checks in `supabase/functions/reader-invitations/handler.ts`. For signed-out Readers, bind the explicit acceptance intent to this invitation and the requested account. Verify the account before completing acceptance. Cancel that intent on account change, replacement, expiry or sign-out. Signed-in Readers see their account and can switch. | Exactly one eligible account gains Reader access. No access on preview, install, cancellation or decline. Test wrong email, owner, two concurrent claimants, same-account retries and revocation after saving. Reveal family details only after authorization. |
| 6. Release | Ship receivers and fallback before changing the strict link producer in `createInvitationLink` and the app link helpers. Validate the new route with synthetic data, then enable issuance separately. | Roll back by switching new issuance to the old route while continuing to handle both. Preserve the closed hosted gate and existing authentication routes. |

The proposed Clip stores the existing invitation secret as a private reference. The invitation’s server expiry stays seven days from issue. Preserve the separate one-hour pending sign-in limit. Revalidate when restoring and again on acceptance. Clear expired, revoked, declined and consumed entries. A missing item or interrupted request is not evidence of expiry.

## Scope to confirm before shipping

- The prototype uses a deliberate **Save invitation** tap inside the Clip. It gives the Reader a useful action and confirms persistence before opening the store. See [Apple’s App Clip design guidance](https://developer.apple.com/design/human-interface-guidelines/app-clips/).
- The handoff can be tested with existing email magic links. The chart’s typed email code and completing acceptance after verification require separate auth and product work under A-03. Do not infer consent from a successful sign-in alone.
- Verified-email recovery is a proposed extension for addressed invitations only. Require authenticated server-side matching without disclosing pending invitations to unauthenticated users. A shared link has no recipient address. If the Clip is unavailable or its data is missing, reopen the original message.
- Exclude the earlier browser-acceptance experiment from release. The public landing page may explain installation and recovery. It must not offer web acceptance. Keep legacy sign-in handling separate.

## Verification

Run the chart checks from the repository root now.

```sh
node design/invite-journey/verify.mjs
```

For implementation, add importer tests to the app sweep and extend the existing auth redirect, pending invitation, Edge Function and local database suites. Run from the repository root.

```sh
(cd apps/app && node scripts/test-auth-redirect.mjs && node scripts/test-pending-invitation.mjs)
(cd apps/app && pnpm lint && pnpm exec tsc --noEmit && pnpm run test:sweep)
deno test --allow-read=supabase/functions supabase/functions/reader-invitations/handler.test.ts supabase/functions/reader-invitation-preview/handler.test.ts
./scripts/test-supabase-rls-docker.sh
```

### Physical iPhone acceptance record

Record synthetic case ID, OS version, build IDs, invocation channel and pass/fail only. Distinguish simulated tests from signed distribution. Do not attach links, screenshots, family data or credentials.

| Case | Expected observation | Result |
| --- | --- | --- |
| C1 · Messages, no app | Clip opens, saves, installation completes, Home Screen launch resumes the exact invitation without returning to Messages | Pending |
| C2 · App installed | Signed-out Reader resumes after authentication. Signed-in Reader goes straight to confirmation. Neither launches the Clip | Pending |
| C3 · No handoff | Missing item or unsupported Clip context offers original-message recovery. Ordinary first launch still works | Pending |
| C4 · Interrupted | Retry works offline after reconnect. Termination during import causes no loss or duplicate acceptance | Pending |
| C5 · Invitation changed | Revoke after save, expire, replace with a newer invite and sign out in separate runs. No stale grant or family details | Pending |
| C6 · Identity | Wrong account cannot claim addressed invite. Shared invite has one winner. Same-account retry does not duplicate access | Pending |
| C7 · Regression | Legacy invitation still opens, sign-in callback works, generic onboarding works without an invite | Pending |
