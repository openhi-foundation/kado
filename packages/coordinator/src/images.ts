import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { z } from "zod";

/** What the image model answers: base64 images, or why it made none. */
const ImageReply = z.object({
  images: z.array(z.string()).nullish(),
  error: z.string().nullish(),
});

/** What an image model is asked for. */
export interface ImageRequest {
  readonly prompt: string;
  readonly count: number;
  readonly width: number;
  readonly height: number;
  /** A picture to vary or edit; left out, a new one is made from the prompt. */
  readonly source?: {
    readonly bytes: Buffer;
    /** Edit: the part of the picture the prompt changes, in words. */
    readonly edit?: string;
  };
}

/** A text-to-image model, Bedrock's in the cloud and scripted in specs. */
export interface ImageModel {
  /** What one picture costs, in dollars. */
  readonly costPerImageUsd: number;
  /** What one landscape or portrait picture costs; the bigger size's price. */
  readonly costPerLargeImageUsd?: number;
  generate(request: ImageRequest): Promise<Array<Buffer>>;
}

/** The model that makes Kado's pictures until another is named. */
export const DEFAULT_IMAGE_MODEL = "amazon.nova-canvas-v1:0";

/** Nova Canvas's list price for a standard-quality picture up to 1024×1024. */
export const NOVA_CANVAS_COST_USD = 0.04;

/** Nova Canvas's list price for a standard-quality picture up to 2048×2048. */
export const NOVA_CANVAS_LARGE_COST_USD = 0.06;

/** The longest prompt Nova Canvas takes. */
export const MAX_PROMPT_CHARS = 1000;

/** Nova Canvas through Bedrock, with Kado's own AWS access. */
export class BedrockImageModel implements ImageModel {
  public readonly costPerImageUsd = NOVA_CANVAS_COST_USD;
  public readonly costPerLargeImageUsd = NOVA_CANVAS_LARGE_COST_USD;

  public constructor(
    private readonly modelId: string = DEFAULT_IMAGE_MODEL,
    private readonly client: BedrockRuntimeClient = new BedrockRuntimeClient(
      {},
    ),
  ) {}

  public async generate(request: ImageRequest): Promise<Array<Buffer>> {
    const text = request.prompt.slice(0, MAX_PROMPT_CHARS);
    const config = {
      numberOfImages: request.count,
      width: request.width,
      height: request.height,
      quality: "standard",
    };
    const source = request.source;
    const body = !source
      ? {
          taskType: "TEXT_IMAGE",
          textToImageParams: { text },
          imageGenerationConfig: config,
        }
      : source.edit
        ? {
            taskType: "INPAINTING",
            inPaintingParams: {
              text,
              image: source.bytes.toString("base64"),
              maskPrompt: source.edit,
            },
            imageGenerationConfig: {
              ...config,
              width: undefined,
              height: undefined,
            },
          }
        : {
            taskType: "IMAGE_VARIATION",
            imageVariationParams: {
              text,
              images: [source.bytes.toString("base64")],
              similarityStrength: 0.7,
            },
            imageGenerationConfig: config,
          };
    const response = await this.client.send(
      new InvokeModelCommand({
        modelId: this.modelId,
        contentType: "application/json",
        accept: "application/json",
        body: JSON.stringify(body),
      }),
    );
    const out = ImageReply.parse(
      JSON.parse(new TextDecoder().decode(response.body)),
    );
    if (out.error) throw new Error(out.error);
    return (out.images ?? []).map((i) => Buffer.from(i, "base64"));
  }
}
