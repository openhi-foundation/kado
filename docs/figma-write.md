# Working with Figma

`kado-assistant figma` reads frames from your org's connected Figma file. `kado-assistant figma_write` lets the **Designer** role write approved designs (see [Documents and images](images.md)) back into Figma as editable frames, then link those frames on the issue and pull request.

The coordinator makes every Figma API call using your org's Figma token, so workers never hold Figma credentials.

## Setup (org owner)

First check that your [Kado org](kado-orgs.md) has a [role](roles.md) named `designer`. The coordinator checks the role name even if the role file sets `canWriteFigma` to `true` or `false`. Writes also require an active connection with a token and an allowed file or project.

1. Connect your Figma token:
   ```bash
   pbpaste | kado org figma <org>
   ```
2. Grant write scope to a file. To allow a project instead, replace `--file <key>` with `--project <id>`.
   ```bash
   kado org figma-write <org> --file <key> --mode add
   ```
   You can also configure this in Slack (`propose_figma_write`, confirmed by an owner or Kado admin). To revoke write access, run `kado org figma-write <org> --remove`.

### Write modes

- **`add` (default):** Creates new pages and frames only. Existing human-authored pages and frames are never overwritten.
- **`edit`:** Also allows updating frames that Kado previously created (tracked by frame ID on the connection). Human-authored frames are never modified.

## How writes reach Figma

- **Figma MCP:** Writes frames directly via Figma's remote MCP server (`https://mcp.figma.com/mcp`) when supported by your connected account.
- **Figma Plugin queue (optional):** When `KADO_FIGMA_PLUGIN=1` is enabled on the coordinator, frames are queued as artifact jobs for Kado's Figma plugin to apply.

## Limits & safety

- Up to 6 frames per call (dimensions up to 4000px, HTML up to 100,000 characters), using images generated in the current run.
- Every call passes Kado's secret and decoy scanner before leaving the coordinator.
