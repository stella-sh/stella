# App Store privacy answers (Stella Rune)

What to enter in App Store Connect › App Privacy for the iOS app. It matches the app's privacy
manifest (`StellaRune/PrivacyInfo.xcprivacy`, `NSPrivacyCollectedDataTypes`) and the published
privacy policy (`packages/contracts/legal-text.ts`). Change all three together.

**Do you or your third-party partners collect data from this app?** Yes.

**Tracking:** No. The app has no advertising SDK, no IDFA and no App Tracking Transparency prompt, and
nothing it collects is combined with other companies' data for advertising or shared with data brokers.

Every type below is **linked to the user** (the app needs a signed-in account) and **not used for tracking**.

| App Store category › type | Purposes | What it is |
| --- | --- | --- |
| Contact Info › Email Address | App Functionality | Account email: sign-in, account and security emails (Resend). |
| Contact Info › Name | App Functionality | Name from the account or from Apple/Google sign-in. |
| Identifiers › User ID | App Functionality | Account id; Apple/Google account identifiers for sign-in and for revoking Sign in with Apple when the account is erased. |
| Identifiers › Device ID | App Functionality | The phone's random device id and push installation id, and its push token (Expo and Apple's notification service). Not the IDFA or IDFV. |
| User Content › Photos or Videos | App Functionality | Photos and videos the user attaches or takes with the camera, stored with the conversation and in Drive. |
| User Content › Audio Data | App Functionality | Dictation and voice conversations, sent for transcription or realtime voice (Meta, OpenAI or a configured provider); the transcript is kept in the conversation. |
| User Content › Other User Content | App Functionality | Messages, replies, memory, files and attachments other than photos, Drive files, tasks, schedules and apps. |
| Purchases › Purchase History | App Functionality | Plan and subscription status (Stripe checkout on the web, offered only on a US storefront). |
| Usage Data › Product Interaction | Analytics, App Functionality | Usage and operational records (models, tokens, cost, success or failure) the service keeps for limits and billing, and the account's optional telemetry (on by default; the user turns it off under Account › Memory). |
| Diagnostics › Crash Data | App Functionality | Crash reports and MetricKit crash payloads, **only after the user turns on Account › Share diagnostics**, saved into that user's own Drive. |
| Diagnostics › Performance Data | App Functionality | Hang, launch and lag measurements, same opt-in and destination. |
| Diagnostics › Other Diagnostic Data | App Functionality | The app's run log (`engine.log`), same opt-in and destination. |

**Not collected:** precise or coarse location, contacts, health and fitness, financial info (card
numbers stay with Stripe), browsing or search history, sensitive info, emails or text messages read
from the device, advertising data, and other data types. The camera is used on the device
(photos the user then sends are counted above; QR codes pair a computer or connect a server).

## Data used to track you

None.

## Notes for review

- Account deletion is in the app (Account › Delete account). Erasure revokes Sign in with Apple
  tokens (`workers/cloud-builder/src/auth/apple-grants.ts`); when the app never got a token to
  revoke, the confirmation tells the user how to remove Stella in Settings › Apple Account ›
  Sign-In & Security › Sign in with Apple.
- Diagnostics are recorded on the phone and filed per account and server; files of one account are
  never sent to another's Drive, and unsent files are deleted after seven days.
