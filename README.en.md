# DSH Cursor Connect

[中文](README.md)

A DeepSeek Harness (DSH) plugin for using Cursor models through the official `@cursor/sdk`. Sign in with a Cursor account or supply an API key. The plugin does not reverse-engineer Cursor's private protocol or read local sign-in credentials from the Cursor desktop app or CLI. Calls count against your own Cursor subscription.

Install a prebuilt package from [GitHub Releases](https://github.com/Earmo/dsh-cursor-connect/releases), or build a package from source. It is not yet published to npm.

## Features

- **Provider path**: Cursor models appear in the DSH model picker (provider `cursor`) and stream both text and thinking. Tool calls made by the model are handed back to DSH, which runs them through its usual approval flow; Cursor's own read, write and shell tools are unavailable.
- **Settings card**: sign in with Cursor or enter an API key, check connectivity, manage models (enabled set, context tier, thinking level, other declared parameters, Max mode, image input).
- **CLI diagnostics**: `doctor`, `status`, `logout`, `logout-browser`.

## Screenshots

### Settings

![Cursor settings: authentication and model catalog](docs/image/setting.png)

### Chat

![Cursor chat with an image input example](docs/image/chat.png)

## How it works

### Provider path

DSH sends OpenAI completions requests to a loopback endpoint on `127.0.0.1`. The SDK creates a local Cursor agent with only the `mcp` tool group and no local settings (`settingSources: []`). Directly available tools have a `dsh__` prefix. The host's `deferLoading` tools are available on demand through `mcp_execute_tool`.

The plugin hands each batch to DSH for approval and execution with `finish_reason: tool_calls`. If the initial tool list includes `pwsh`, `bash` or `mcp_execute_tool`, SDK `customTools` callbacks wait up to 10 minutes for results. Other lists and tools added or changed during a run use a separate HTTP MCP server on `127.0.0.1` with a 55-second default wait. The earliest pending deadline limits the wait for parallel calls. Both paths return text and supported images by call ID. Stop generating in the session header cancels pending calls and the current run. After a timeout or disconnect, the original session can resume with a valid recovery record and the same identity, without disturbing other sessions. The plugin leaves the host's global timers untouched.

When eligible, multi-turn conversations reuse one Cursor agent and send only the new user message (requiring the same model, credential, and parameters, matching prefix history including prior assistant text, and a single new user message at the end). The agent is rebuilt from the current conversation, trimming older turns to fit the context budget, when the system prompt, history, branch or compaction summary, model, credential, or parameters change, and after 20 consecutive incremental sends. See the [design notes](docs/DESIGN.md) for details.

Unloading the plugin closes chat connections that are still waiting for credentials. Credential writes already accepted by DSH remain in the queue.

## Installation

### Requirements

- Development and local regression tests use DSH `0.4.0-rc.1`. The plugin also supports `0.3.0-rc.1`, `0.2.2-rc.3` and `0.2.2-rc.5`. See `engines.dsh` in `package.json` for the full range.
- The plugin and standalone CLI require Node.js `^22.19.0 || >=24`. DSH `0.4.0-rc.1` itself requires `^24.22.3 || >=26.13.1`. The desktop app includes Node.js.
- pnpm `10.33.2`. The repository sets `useNodeVersion` to Node.js `24.22.3` for development scripts. The first run needs a download or a cached copy. The system default and the plugin's runtime dependencies stay unchanged.

### Install from a Release (recommended)

```sh
dsh plugin --profile <profile> add https://github.com/Earmo/dsh-cursor-connect/releases/download/v1.3.1/dsh-cursor-connect-1.3.1.tgz
```

Restart the DSH process for that profile afterwards. The prebuilt package includes the plugin artifacts; the package manager installs the Cursor SDK and its native platform package.

### Build and install from source

```sh
pnpm install
pnpm run check
pnpm pack
dsh plugin --profile <profile> add ./dsh-cursor-connect-<version>.tgz
```

Restart the DSH process for that profile afterwards.

Install the packed `.tgz`; do not hand the source directory to `dsh plugin add`. A directory is recorded as a link, the installer does not fetch transitive dependencies, and the SDK's native platform package (`@cursor/sdk-win32-x64` on Windows) will be missing.

### Verify the installation

- Open DSH settings: a **Cursor** section should appear in the left navigation, and the card shows the SDK version.
- Run `pnpm exec dsh-cursor-connect doctor --profile <profile>` in the profile directory with the instance's corresponding `DSH_HOME` to check the SDK, current authentication, the MCP loopback port and the Cursor CLI.

## Configuration

### Cursor account

In Cursor settings in DSH, select **Cursor account**, then click **Sign in with Cursor** and complete the authorization in your browser. The Cursor SDK issues a credential for the current profile. Once the model catalog is ready, select the models you want to use in DSH. Account sign-in requires the local DSH profile service and an authenticated browser or desktop session. A DSH API session alone cannot sign in or reveal a saved key.

Successful sign-in selects account mode. Existing API keys and environment variables are retained. Select **API Key** to switch back. Signing out or letting a credential expire leaves account mode selected without automatically falling back to an API key, so you can sign in again.

An identity change cancels existing chats and held tools and invalidates recovery records for old tool results. Late results submitted alone from an old turn do not continue under the new identity.

### API key

In API key mode, create an API key in the [Cursor Dashboard](https://cursor.com/dashboard). Key sources take effect in this order:

1. The key entered in the settings card (config field `apiKey`, marked secret). Saving also writes it to the local vault; clearing removes it from both.
2. The environment variable `CURSOR_API_KEY`, for headless or scripted use.
3. The local vault `$DSH_HOME/.cursor-connect.json` (`~/.dsh/.cursor-connect.json` when `DSH_HOME` is unset). Writes set the file mode to 0600; on Windows this only toggles the read-only bit, so protection relies on the access control of your user directory.

The vault is ignored if its JSON cannot be parsed, its version is unsupported, or its key field is invalid. A key from settings or the environment variable still works, with settings taking precedence. If neither supplies a key, status and chat report that no key is configured.

When the active source is plugin settings or the local vault, opening settings shows the saved key's mask by default. The status area lists the active key's source and fingerprint (a short hash derived from the key). Viewing, copying or editing reads the saved key from plugin settings or the vault on demand (it does not read a key from the environment variable). "Probe" lists models once with the key; an invalid key is reported as "Key is invalid" without the SDK's raw error.
If the probe request fails or returns an invalid response, the card reports that connectivity could not be confirmed. A successful retry shows the new result.
If clearing the key is not confirmed within 5 seconds, the card checks the current status without resending the clear request. It shows the status as unknown if the check fails.
A browser timeout does not cancel a write that DSH has already accepted. If the host write stays pending, reloading the plugin preserves the write order. Check the key status after DSH recovers or restarts.
Changing the active key cancels calls tied to the previous identity, including prepared calls that have not started sending. Saving the same key again does not cancel chats.

### Model catalog

- "Refresh" fetches the models your account can use from the SDK. Until you save a selection, only the model with id `default` from the catalog is enabled automatically; if the account catalog has no such id, the picker is empty. After saving, the saved selection applies (saving an empty selection likewise leaves the picker empty); the routing model `auto` never enters the catalog. Selections are drafts until saved.
- Context tiers, thinking levels and other parameters such as `fast` offer only the values the SDK declares for that model; when the default variant lacks a parsable context declaration, the plugin falls back to a 200k window.
- Max mode is a per-model switch and is off by default. While it is off, values that exist only in Max variants are neither shown nor sent.
- Thinking levels depend on the current context tier, Max setting, and other parameters. When the catalog declares a thinking level only through variants, the selected variant-derived values must match a single variant. Independently declared values remain available subject to Max restrictions.
- Changing a parameter resets an unavailable thinking level to the default in the draft. If the default level is unavailable, the first compatible level applies. Variant defaults that do not fit can be omitted. Explicit choices are still validated. Saving and chat both reject explicitly selected thinking combinations absent from the catalog. While Max is off, they also reject explicitly selected Max-only context tiers or other parameter values on enabled models.
- The saved thinking level is exposed to DSH as that model's default. When neither the session nor its inherited host default specifies a level, the picker shows the effective level and requests use the same default. A manual session choice takes precedence, including explicitly disabling thinking. With "Use the default" selected in the card, the default variant's compatible level applies, or the first compatible level if that default is unavailable.
- Image input is on by default only for models in the measured check table; the table is empty for now, so it starts off for every model. You can turn it on per model, and that choice survives catalog refreshes.

## Usage

### Chat from the model picker

After you select and save models in the settings card, pick a model whose provider is Cursor and chat. Pickers may show the provider as a group, text, or label. Stopping a response also cancels the run on the Cursor side.

The DSH status bar updates generation speed, tokens, cache hit rate and context occupancy after each step. Input includes Cursor's built-in system prompt and cache reads. Output includes reasoning tokens. When a step spans several model calls, the status bar uses the last call's counts. Turn details show the complete total when every step has a usage sample. A tool-only step may lack a sample, in which case DSH may hide the turn details.

### Delegation is disabled

Cursor CLI delegation is disabled: its settings and progress display are hidden, and the `/cursor` command and `cursor_ask` tool are no longer registered. Existing `delegation`, `delegationDefaultDir` and `delegationAllowedDirs` values are retained only for upgrades and rollback; changing them cannot enable delegation. Continue chatting with Cursor models from the model picker.

## Billing and overhead

### Billing

The Provider path calls Cursor with your selected credential. Model calls are billed to your own Cursor subscription, and quota pooling and Max-mode billing follow Cursor's own terms. The plugin serves a single local user; it has no account pool and does not relay requests for others.

### Overhead of Cursor's built-in prompt

The SDK's local agent adds Cursor's own system prompt on top of your messages, and it cannot be removed. The PoC measured it with the fixed prompt `Reply with exactly: pong` (24 characters):

| Model | Input tokens | Of which cache reads | First thinking | First text |
| --- | --- | --- | --- | --- |
| `composer-2.5` | 5045 | 384 | 2420 ms | 2842 ms |
| `composer-2` | 5048 | 384 | 1899 ms | 2173 ms |

Measured on DSH `0.2.2-rc.3`, Node v24.15.0, Windows, `@cursor/sdk` 1.4.1. In this PoC, each of the two new agent runs used roughly 5,000 input tokens, with first text appearing in about 2–3 seconds (these records do not subtract a matched baseline, so fixed overhead is not isolated). Actual input tokens and latency depend on the model and request; session reuse sends only increments so history is not resent every turn, while tool approvals approaching one minute and context changes trigger a rebuild from the current conversation that sends the budgeted history.

## CLI diagnostics

Run these in a profile directory where the plugin is installed. The working directory affects command resolution only; reading account authentication still requires an explicit `--profile`:

```sh
pnpm exec dsh-cursor-connect doctor
pnpm exec dsh-cursor-connect status
pnpm exec dsh-cursor-connect logout
pnpm exec dsh-cursor-connect doctor --json
pnpm exec dsh-cursor-connect status --profile <profile>
pnpm exec dsh-cursor-connect doctor --profile <profile>
pnpm exec dsh-cursor-connect logout-browser --profile <profile>
```

- `doctor`: checks the SDK version, credential state, whether an MCP loopback listener can be opened, and whether the Cursor CLI can be found. When credentials are configured, it lists models once with the real SDK. The port check briefly listens on an OS-assigned port on `127.0.0.1` without requiring a key. The JSON fields `mcpPortAvailable` and `exitCode` report the bind result and command exit code. Exit code `0` means the loopback bind succeeded and the selected profile's auth record has no storage error; it exits with `1` when the bind fails or the auth record is in `storage-error`. Missing or invalid keys, SDK probe failures, or a missing Cursor CLI do not themselves determine the exit code and must be checked in the reported diagnostics.
- `status`: reads current state only (without calling the SDK); in API key mode, shows the active key source, mask and fingerprint.
- `logout`: clears the key from the local vault.
- `logout-browser`: removes the local Cursor sign-in for the selected profile.
- `--profile`: lets `status` and `doctor` read that profile's authentication mode, account sign-in state, and, when available, account and expiration time.
- `--json`: machine-readable output.

The CLI process cannot see the host's settings service. Without `--profile`, it reads only the environment variable and local vault; with a profile, it uses that profile's saved authentication mode. In API key mode its reported source may still differ from the settings card. `logout` does not clear the environment variable or the key in settings. `logout-browser` requires a profile and clears its account credentials while retaining the selected mode. For account mode, use the actual profile name with its corresponding `DSH_HOME`.

## Security and privacy

- The chat endpoint accepts only JSON requests whose Host is `127.0.0.1`, that come from a loopback address and carry the in-process token; the token is compared in constant time and the request body is size-limited.
- The MCP server for tool handoff listens only on a random `127.0.0.1` port, with a random token in the path and a separate random path per run.
- Chat and MCP POST requests both require `Content-Type: application/json`, with optional valid parameters.
- Command-line arguments, logs, diagnostics and regular status responses omit the plaintext key. The vault and account sign-in records are local plaintext JSON files protected by file permissions.
- The plugin does not modify global objects of the host process and does not read or write other plugins' state.
- Your conversation, the DSH system prompt, tool results and images are sent to Cursor for processing and are subject to Cursor's own privacy policy.

See the [privacy notes](docs/PRIVACY.md) for the full picture.

## Known limitations

- The plugin keeps the stop button in the session header while a tool call waits for approval. Tests with DSH `0.4.0-rc.1` host modules and a simulated Cursor agent cover approval, cancellation, continuation and usage. The settings card and model labels passed React `19.3.1` component tests. Installation and the settings card were previously checked in the DSH `0.3.0-rc.1` desktop app. Desktop installation, the Web interface and live approval interaction on `0.4.0-rc.1` still require separate verification.
- The Cursor capsule is supplied through the model catalog's `badge` field. A label renderer selected from another plugin must read that field or delegate to Cursor's renderer; otherwise it may show only the name. The plugin retains its existing slot priority, and label compatibility for other providers requires separate acceptance checks.
- When the plugin recognizes an explicit content rejection from a model provider, it shows a mapped, fixed message as a non-retryable request error. The upstream input includes DSH system instructions, skills, history and tool context, so the last user message alone does not identify the trigger. The plugin does not bypass provider content restrictions.
- A model appearing in the catalog does not guarantee availability in your region. When the SDK explicitly reports this restriction, the DSH failure message shows the original sentence `This model provider is not supported in your region.` without an HTTP/JSON wrapper. The protocol still uses HTTP 400 before streaming, or 400 in the SSE finish reason after streaming starts, so DSH does not retry it as a server failure. Full SDK exceptions are not forwarded, and the plugin cannot remove Cursor's model-access restrictions.
- With [application-based proxy rules](https://www.proxifier.com/docs/win-v4/rules.html), such as Proxifier, match the DSH host process that runs the plugin, not just the Cursor desktop process. Match the launching Node process for standalone CLI use. Keep local loopback connections direct; the plugin does not automatically change system or other applications' proxy settings.
- The `doctor` port check only verifies that the CLI process can listen on loopback. It does not verify tool handoff between DSH and Cursor.
- Delegation is disabled. Real use still reports that Cursor model rounds cannot be confirmed; earlier CLI stub tests did not establish that real delegation works. This version removes all entry points, and previously enabled settings cannot restore the feature.
- The image check table has no measured samples yet, so image input starts off for every model. The plugin accepts parsable inline images and rejects HTTP(S) image URLs; earlier user images are not resent on rebuilds. Tool image handoff passes local loopback tests through the actual adapter, including same-run continuation when the assistant text is absent or whitespace-only; recognition by real models has not been verified.
- Cursor's built-in system prompt cannot be removed; every new or rebuilt agent includes that input.
- When DSH appends time, runtime or background job notices after tool results, the plugin checks their source and text and passes them back with the complete batch of results. User input, unknown sources and compaction summaries still trigger a rebuild. The model may still repeat a tool call on its own.
- The status bar refreshes when a step ends. Usage that the SDK sends after a tool returns appears on a later step. Until the first sample, readings stay hidden. Missing samples leave previous readings in place. Speed also requires measurable decode time in DSH. The plugin neither estimates usage from text length nor rewrites past sessions. If an active SSE stream fails, its final error frame includes only usage already received and not yet reported.
- On stock DSH `0.3.0-rc.5`, when the individual model calls match the step totals, `totalTokens` preserves the full step count. Input, output, cache reads and reasoning reflect the final call to avoid overstating occupancy and triggering early compaction. The status bar omits earlier calls in that step, which can also affect speed and cache hit rate. Incomplete samples still use the aggregate and may overstate occupancy. Usage stays separate from the `stop` decision. DSH still handles explicit context errors from Cursor.
- Late reasoning details cannot update a completed response. Cache-read details that arrive after a tool handoff cannot update the original response either. When the continuation has no new input, it cannot account for those late cache reads. Local usage-event tests cover reasoning details that arrive on time with DSH `0.2.2-rc.3` and pi-ai `1.3.0`, DSH `0.3.0-rc.1` and pi-ai `1.9.0`, and DSH `0.4.0-rc.1` and pi-ai `1.11.0`.
- The plugin treats `connection_stalled` from the Cursor SDK as a timeout. If the plugin has received the tool results and the continuation has yet to produce output, DSH can retry under its configured policy. The plugin rebuilds the conversation with the existing results in the same session and under the same identity, without running the tools again. Stopping the turn or changing identities prevents those results from triggering recovery.
- Rebuilding resends as much history as the context budget allows and can increase input costs. An approval timeout, an MCP disconnect or a message prepended during approval also triggers a rebuild. By default, the plugin retains up to 64 recovery IDs for 30 minutes. After a successful rebuild, duplicate results cannot trigger another rebuild while their IDs are retained. Local loopback tests verify that disconnect recovery uses only the first valid result's text, images, and failure status. If the client returning the result disconnects while the plugin is waiting for the old run to cancel, the plugin cleans up the old run and skips rebuilding for that request. Normal approval and continuation, and clicking Stop generating during approval, were verified in the live DSH `0.2.2-rc.5` Web UI with a stub Cursor agent. The stop control depends on the host providing the session header slot, approval state, and cancellation permission. Continuation after long waits with the real Cursor SDK remains unverified.
- The known `text-only` ACP prefixes from billion-context are supported: when the assistant echo only adds a recognized annotation, the run can continue and receive the new assistant IDs. Literal lookalike tags in the original assistant text do not produce reference notes. History fingerprints retain the full text: changes to annotation attributes, message IDs, actual text, tool arguments, or history summaries still follow the rebuild rules. Newly inserted literal text with exactly the same prefix format cannot be distinguished from an annotation by text alone and is treated as an annotation; unknown formats are not matched permissively. Local loopback tests with a simulated SDK cover this behavior; a live Cursor session with the compression plugin remains unverified. Rebuilds caused by rejected tool continuations log only a controlled reason code.
- After successful Cursor compaction, the current run can still receive matching tool results. A fallback trim or a subsequent conversation turn rebuilds from DSH history. Oversized older tool outputs may retain just the start, end and an omission marker. The model may need to read missing details again. The original session stays intact.
- Tools and MCP servers still enforce their own timeouts. Check existing job status or output after a timeout to avoid starting a task twice. When an older host supplies neither deferral flags nor tool history, the plugin uses its tool list as provided.
- Each profile stores one Cursor account sign-in. Expiration is returned by the SDK, and you must sign in again after it expires. Cursor controls account permissions and key issuance. Sign-out clears local account credentials and rewrites the record while retaining the selected authentication mode, without automatically falling back to an API key. Revoke the key in the Cursor Dashboard.
- `@cursor/sdk` is still in beta, and API changes may require plugin updates.
- The settings card shows the detected SDK version even without an API key. If no version is detected, installation is unconfirmed. This does not check native SDK dependencies or connectivity to Cursor.
- A default thinking level is displayed only when it maps exactly to a DSH-supported level and the parameter combination is valid. SDK-specific levels are still handled by the plugin when sending; the picker may continue to show `Default`. DSH saves the last model or effort selection as its host default, so new sessions may inherit an explicit level. Selecting a model may save its then-current default even without manually changing the effort. The plugin does not overwrite these existing or inherited levels with a new card default.
- Card filtering, save validation, and the parameters sent to the SDK pass tests with a simulated catalog. Host resolution and local loopback tests cover per-model defaults, manual session overrides, and explicit thinking disablement; agreement between the live DSH settings page and model picker has not been verified.
- The CI configuration covers Ubuntu and Windows. A passing local check does not establish that both CI jobs passed; verify the results for the revision being delivered. macOS remains untested.

## Documentation

- [Design notes](docs/DESIGN.md): boundaries, module structure, tool handoff and timeout strategy, session reuse rules
- [Privacy notes](docs/PRIVACY.md)
- [ADR-0001: official SDK, no private protocol](docs/adr/0001-official-sdk-not-private-protocol.md)
- [ADR-0002: cancel and rebuild held calls before timeout instead of a global patch](docs/adr/0002-no-global-timeout-patch.md)
- [ADR-0003: launch only recognized Cursor CLI builds from the default install](docs/adr/0003-cursor-cli-launch-trust.md)
- [ADR-0004: Cursor account sign-in and profile storage](docs/adr/0004-cursor-browser-login.md)
- [Changelog](CHANGELOG.md)

## Acknowledgements

The plugin shell, settings-card look and release engineering follow LaoDing's plugin family ([dsh-connect-qoder](https://github.com/dingminhua/dsh-connect-qoder), [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy), [dsh-connect-trae](https://github.com/dingminhua/dsh-connect-trae), MIT). The tool-handoff state machine, session fingerprint and rebuild prompt draw on [pi-cursor-sdk](https://github.com/fitchmultz/pi-cursor-sdk) (MIT). `@cursor/sdk` is under Cursor's proprietary license and is not distributed with this plugin. See the [third-party notices](THIRD_PARTY_NOTICES.md).

## License

MIT; see [LICENSE](LICENSE).
