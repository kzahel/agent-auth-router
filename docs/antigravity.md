# Antigravity routing

AAR routes Antigravity sessions through personal Google subscription accounts.
Enroll each account in its own profile, pool accounts, and grant access to a
paired app such as Yep Anywhere. Use `agy` 1.5.22 or newer for quota readings.
Google determines eligibility and its [Antigravity terms](https://antigravity.google/terms)
apply.

## Turning it on

On the router host, install the official `agy` CLI. In AAR Settings, select
**Enable Antigravity routing**. Routing starts off. From the command line, the
router owner can enable it with:

```sh
printf '%s\n' '{"provider":"antigravity","enabled":true}' | aar owner settings/experimental-providers
```

## Enroll a Google account

Add an Antigravity account in AAR or use the CLI:

```sh
aar account add google --provider antigravity
aar account login-command google
```

Run the printed `agy acp --login` command in a terminal on the router host.
It sets `HOME` to the enrolled profile and
`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` to use that profile's token file.
`SSH_CONNECTION` selects the CLI's browser-link sign-in flow. Open the link
in a browser and paste the authorization code into the terminal when prompted.

In AAR, use **More → Check sign-in** for the saved login and **Refresh usage**
for Google's quota and model information. The CLI equivalents are
`aar account list` and `aar account quotas google`.

### Google asks for account verification

A saved login can be ready while Google still requires account verification
for usage and inference. Run `agy usage --json` with the same profile
environment printed by `aar account login-command google` to get Google's
verification link. Keep the environment assignments and replace
`agy acp --login` with `agy usage --json`.

Open the verification link as the same Google account. If Google shows a QR
code, scan it with your phone and approve the request. Then refresh usage
and retry the session prompt. This browser step finishes on Google's site.

## Use the account in Yep Anywhere

Install `agy` on the Yep Anywhere server as well.

1. In AAR, create an **Antigravity** pool and add the enrolled account.
2. In **Connections → Manage access**, grant the pool to the specific
   Yep Anywhere connection from which you start sessions.
3. In Yep Anywhere, open **New Session → Antigravity → Show advanced options
   → Pool**. Choose the pool and, with the Manual policy, an account.

AAR pins the selected account for that session. Yep Anywhere creates a
per-session loopback proxy for the routed CLI. Existing Antigravity sessions
continue on their pinned account.

## Standalone CLI bridge

For an execution host without a paired integration, create a client grant
on the router:

```sh
aar client add devbox --antigravity google
```

Save the client token in an owner-only file on the execution host. Use one
grant and token file per host. Start the bridge with a dedicated profile
directory and an available loopback port:

```sh
aar antigravity bridge --gateway https://aar.example.com \
  --token-file "$HOME/.config/aar/antigravity-token" \
  --home "$HOME/.aar-antigravity" --port 8421
```

The bridge prints the environment for a CLI or compatible Yep Anywhere server
launched on that host:

```sh
export CLOUD_CODE_URL=http://127.0.0.1:8421
export GEMINI_HOME="$HOME/.aar-antigravity"
export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
export SSH_CONNECTION='127.0.0.1 0 127.0.0.1 0'
```

With a manually configured ACP client, pass the profile as
`--gemini-dir "$GEMINI_HOME"` and the endpoint as
`--cloud_code_endpoint "$CLOUD_CODE_URL"`. Yep Anywhere passes the profile
explicitly and uses it for native history. Run the bridge alongside the client
in a dedicated environment for personal Google sign-in. Hosted gateways use
the [same TLS setup](remote.md) as other AAR routes.

## How it works

- AAR obtains the catalog and thinking levels from an official `agy acp`
  session setup. It runs `agy usage --json` in the enrolled home for Gemini
  and Claude/GPT quota windows. The official CLI owns login and token
  renewal. AAR coordinates metadata reads, renewals and sign-ins against
  the same profile.
- Routed `agy acp` instances use the documented Cloud Code endpoint
  override. They send setup and inference RPCs, currently under
  `/v1internal:`, to their loopback proxy. The proxy uses the AAR binding
  token. AAR forwards allowlisted requests to Google's Cloud Code service
  with the selected account's credential.
- The allowlist covers POST requests for streaming inference
  (`streamGenerateContent`), JSON inference (`generateContent`, used by the
  built-in `search_web` and `generate_image` tools), and selected read-only
  setup and support RPCs such as token counting, URL checks, search snippets,
  media lookup and quota reads. AAR shows both inference routes in recent
  requests and includes them in the session summary for their binding.
- The routed CLI profile holds a local marker. The proxy keeps the AAR
  token and the router keeps the Google credential. Antigravity's enterprise
  gateway mode uses a separate protocol.

### Turning routing off

Paired apps stop seeing Antigravity accounts and pools in selection. New
metadata reads, binding operations and inference calls are refused. Inference
already streaming can finish. Accounts, pools, grants and pins persist and
take effect again when the owner re-enables routing. Official CLI sign-in
remains available. See the [control protocol](control.md#experimental-providers)
for the disabled-provider responses.

## Compatibility evidence

- **2026-12-04, `agy` 1.5.24 traffic stats.** A fresh personal login served a
  new Gemini 4 Hydrogen turn and resumed it after a router restart. Both
  turns appeared under one binding in Recent sessions. AAR's model and
  token counts matched the response stream, including cached input and
  thinking tokens on resume.
- **2026-12-04, `agy` 1.5.24.** A personal Google login completed phone
  verification. AAR then read four quota windows via the official CLI and a
  pooled Gemini 4 Neon session launched in Yep Anywhere returned a reply.
  The router recorded HTTP 200 for inference on the selected account.
- **2026-11-25, `agy` 1.5.14.** A local routed session completed text and
  tool turns and resumed after restarting its CLI. A separate loopback OAuth
  fixture verified that `agy models` renewed and saved an expired credential.
- **macOS file storage.** From 1.5.16, an SSH session can use an unlocked
  macOS Keychain. A 1.5.17 resume initially presented the Keychain login to
  the proxy. Setting `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` made new and resumed
  routed sessions use their profile marker, and the enrolled-account CLI
  renewed through the file store. Current AAR helpers and Yep Anywhere's
  routed launches set it explicitly.
