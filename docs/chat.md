# Kado chat

Use `kado chat` to ask a question, draft a checklist, or check work in progress. You need the [Kado CLI](cli.md) and access to an installation with chat enabled. You can chat without a local worker or a repository.

## Sign in

```bash
kado login
kado auth status
```

Sign in with GitHub in your browser. If your team hosts Kado, use `kado login --url kado.corp.example` with your team's hostname. Your user token is separate from operator credentials. Run `kado logout` to end the session.

## Basic usage

Start with a draft you can review in the terminal.

```bash
kado chat "Draft a vendor renewal checklist. Include the renewal date, cost, and who needs to approve it."
kado chat --continue "Add a section for missing documents."
```

Run `kado chat` on its own for an interactive session. Type `exit` to finish. Use `--continue` for the last conversation or `--conversation <id>` for a specific one. Try the [vendor renewal walkthrough](first-task.md) for a complete example.

### Review proposed actions

When an action needs confirmation, Kado lists the pending actions and asks `Do it in <org>? [y/N]`. Press Enter to leave them unconfirmed. Check the organization and every action before answering yes.

For scripts, run `kado chat --json "What needs review?"`. The response includes `conversationId`, `org`, `reply`, `actions`, and `pending`. After reviewing **all** pending actions, confirm them together with `kado chat --conversation <id> --yes`. The confirmation response includes `confirmed`.

## More than one installation

You can sign in to OpenHI Cloud and your company's self-hosted Kado with separate profiles. Replace `kado.corp.example` with your team's hostname.

On Windows x64, [check Windows availability and install the CLI](install.md#windows-x64), then run `kado login --url kado.corp.example`. On macOS and Linux, your team can also provide a shell installer at `https://kado.corp.example/install.sh`.

```
kado login                                   # OpenHI Cloud
kado login --url kado.corp.example           # a self-hosted installation
kado auth status                             # every profile, which is the default, and who you are in each
kado chat --profile kado.corp.example "..."  # or KADO_PROFILE=kado.corp.example
```

`kado login` asks the installation (`GET /v1/auth/config`, public) how to sign in, which API versions it speaks and which
features it has, and follows the answer. The first installation you sign in to becomes the default. The profile takes its name from the installation's host unless you pass `--profile`. If the installation's API version and your `kado` don't match, it
says which to update: the installation or `kado`. A feature the installation doesn't list (the built-in ContextNest nest,
GFL workflows) is reported as "not available in this installation".

To select an installation and organization for everyone working in a repository, add a `.kado.json` at its root.

```json
{ "installation": "https://kado.corp.example", "org": "acme" }
```

Kado checks `--profile` first, then the repository's pin, then `KADO_PROFILE`, then the default.
`--help` lists only the commands that apply to the installation you are signed in to and your role. Operator commands
(`kado org ...`, `kado pool ...` and the rest) are refused against OpenHI Cloud, which its own operators run
(`KADO_CLOUD_OPERATOR=1` is for them).

## How org selection works

A continued conversation keeps its original organization unless you supply `--org`. For a new conversation, Kado uses the first match below.

1. `--org <org>` on the command
2. the `org` in the repository's `.kado.json`
3. `KADO_ORG` in the environment
4. the current repository: if its `origin` remote's owner belongs to exactly one Kado org you are a member of
5. a default you set: `kado config set org <org>`
6. your only org, if you belong to just one
7. otherwise, Kado stops and lists the available organizations

## Filing cards through the PM role

The built-in PM role follows software delivery conventions. It checks for duplicates, groups small fixes, sizes each card to one pull request, writes `Why`, `What`, and `Done when` sections, and follows the [board's rules](board-automation.md).

For teams that deliver packets, reports, or other artifacts, an operator can customize the [PM role](roles.md) to describe the team's card format and review process. If the installation has a GraphFlow runtime connector, you can also [launch a registered workflow](workflows.md#launching-a-workflow-from-chat) from chat.

## Using `kado chat` from Claude Code or another agent

For a software project, you can have your local AI agent file work through `kado chat --json` so cards follow the board rules. Set your organization first.

```bash
kado login
kado config set org acme
```

Add this snippet to `~/.claude/CLAUDE.md` (or your repo's `CLAUDE.md`):

```markdown
## Tickets go through Kado

- Use `kado chat --json "<what you want>"` to file or update cards instead of `gh issue create`.
- Report the links from `actions`. Show me every action in `pending`. Only if I approve all of them, run `kado chat --json --conversation <conversationId> --yes`.
- Continue a thread with `--continue`.
```

## MCP (`/v1/mcp`)

The coordinator speaks MCP over Streamable HTTP (JSON responses, no streaming) at `POST /v1/mcp`, for clients such as Claude Desktop, Codex and Cursor. Send the same bearer token `kado login` gives you.

Use `chat`, `status`, and `board_overview` to ask about work. Each call uses your identity and requires an `org` you belong to.

- **Direct actions.** `start_work`, `steer_work`, `cancel_work`, and `answer_question` can change work in progress without a separate proposal.
- **Proposals.** `create_card` proposes an issue. Review the summary before passing the proposal ID in the `proposals` array to `review_proposal`. Only the same login in the same organization can confirm it.

Kado limits MCP clients to an approved set of tools. They cannot merge a pull request.

A browser `Origin` is accepted only if it is `KADO_API_ORIGIN` or listed in `KADO_MCP_ALLOWED_ORIGINS`; requests with no `Origin` (desktop clients) are fine. Every answer passes the outbound secret scan (a hit is withheld), each person is limited to 30 calls a minute per coordinator instance, request bodies are capped at 64 KB and text arguments at 20,000 characters, and each call is logged as a `kado.mcp` audit line (who, tool, org, outcome, sizes; never the text).

The MCP endpoint does not yet support OAuth 2.1 with PKCE or scoped personal API tokens.
