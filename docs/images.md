# Documents and images

Kado reads documents and images attached to board cards, comments, and Slack threads (such as vendor PDFs, spreadsheets, HR packets, or screenshots), and can also generate new images for design and documentation tasks.

## Reading attached documents and images

When someone attaches a file to a GitHub issue, comment, or Slack message, Kado downloads it into the run's isolated attachments folder before the agent starts so the agent can read and reference it directly.

**Supported document formats:**
- `PDF` (`.pdf`)
- Word (`.doc`, `.docx`)
- Excel and spreadsheets (`.xls`, `.xlsx`, `.csv`)
- Plain text, Markdown, and HTML (`.txt`, `.md`, `.html`)

**Supported image formats:**
- `PNG`, `JPEG`, `GIF`, and `WebP`
- Figma links (frames and exported assets via Kado's Figma tools; see [Working with Figma](figma-write.md))

If a file is too large or in an unsupported format, Kado skips downloading it and notes the reason so the agent knows the file existed.

## Generating images during a run

`kado-assistant image` generates, varies, or edits images from a prompt using Amazon Nova Canvas on Bedrock. Calls route through the coordinator so workers never hold image-model credentials. Generated images are saved to `kado-images/` in the workspace and stored as run artifacts so they can be embedded directly in issues, PRs, or Slack replies.

- **Who can use it.** Kado checks the [role name](roles.md) and current issue labels. A role named `designer` qualifies by default. The coordinator does not use `canGenerateImages` from the role file to grant or revoke access. An organization can allow other roles or labeled cards with settings like these.
  ```json
  { "images": { "roles": ["illustrator"], "labels": ["needs-art"] } }
  ```
- **Limits & budget:** Defaults to 8 images and 16 MB per run (`images.maxPerRun`, `images.maxBytesPerRun`), counted against the org's monthly spend cap and logged in PR provenance.
- **Guard:** Every image prompt passes Kado's secret and decoy scanner before calling the model.

### Designer option flow

When a Designer card has no existing Figma link or reference image, Kado generates two or three visual directions (plus screenshots of HTML layout mockups) and pauses with `Plan for approval:`. Reply with `@kado Option B` or `@kado approved` on GitHub (or `"Option B"` / `"approved"` directly in the Slack thread) and Kado builds that direction and can write the frames into Figma ([Working with Figma](figma-write.md)).

### Self-hosted setup

Set `KADO_IMAGE_MODEL` on the coordinator API function (configured by the CDK stack), grant `bedrock:InvokeModel`, and enable the model in your AWS account's Bedrock console.
