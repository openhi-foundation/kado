import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { Figma, figmaTokenOf } from "../../figma";
import { FigmaWrites } from "../../figma-write";
import { StringFields } from "../../secrets";
import { getArtifacts } from "./environment";
import type { RuntimeStore } from "./store";

export class RuntimeMedia {
  constructor(private readonly store: RuntimeStore) {}

  /**
   * Kado orgs' Figma tokens, from `kado org figma`, read at most every five
   * minutes: a GitHub organization's Kado org's token first, then one kept
   * under its own login from before Kado orgs. None when the installation
   * has no Figma secret.
   */
  private figmaTokens:
    { at: number; tokens: Record<string, string> } | undefined;

  public readonly getFigma = (): Figma | undefined => {
    const arn = process.env.KADO_FIGMA_SECRET_ARN;

    if (!arn) {
      return undefined;
    }

    const load = async () => {
      if (!this.figmaTokens || Date.now() - this.figmaTokens.at > 5 * 60_000) {
        const result = await new SecretsManagerClient({}).send(
          new GetSecretValueCommand({ SecretId: arn }),
        );

        this.figmaTokens = {
          at: Date.now(),
          tokens: StringFields.parse(JSON.parse(result.SecretString ?? "{}")),
        };
      }

      return this.figmaTokens.tokens;
    };

    return new Figma(
      async (owner) => {
        const tokens = await load();

        const kadoOrg = await this.store
          .getCoordinator()
          .kadoOrgFor({ githubOwner: owner })
          .catch(() => undefined);

        // An unclaimed GitHub organization's id is its login, which a Kado org
        // may share: it never reads that org's token.
        if (!kadoOrg?.seeded) {
          return undefined;
        }

        return figmaTokenOf(tokens, kadoOrg?.id, owner);
      },
      undefined,
      undefined,
      // Writes read the Kado org's own token only.
      async (kadoOrgId) => (await load())[kadoOrgId],
    );
  };

  /**
   * Writes to Figma. Plugin jobs are only queued once KADO_FIGMA_PLUGIN=1, set
   * when Kado's Figma plugin exists to run them; until then an org whose
   * Figma has no MCP write tools is told it can't be written to.
   */
  public readonly getFigmaWrites = () => {
    const figma = this.getFigma();

    if (!figma || !process.env.KADO_ARTIFACT_BUCKET) {
      return undefined;
    }

    const plugin = process.env.KADO_FIGMA_PLUGIN === "1";

    return {
      writes: new FigmaWrites(figma, plugin ? getArtifacts() : undefined),
      artifacts: getArtifacts(),
    };
  };
}
