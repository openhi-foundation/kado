import type { PoolSettings } from "@kado/protocol";

/**
 * A container image in an ECR repository named kado-pool-* in the pools'
 * account, which pools may pull from.
 */
export const POOL_IMAGE =
  /^\d{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/kado-pool-[\w./-]+(?::[\w.-]+|@sha256:[0-9a-f]{64})$/;

/** Why a pool's images can't run, or undefined when they all can. */
export const poolImageError = (
  pool: Pick<PoolSettings, "roleImages" | "image">,
): string | undefined => {
  const bad = [pool.image, ...Object.values(pool.roleImages ?? {})].find(
    (image) => image !== undefined && !POOL_IMAGE.test(image),
  );
  return bad === undefined
    ? undefined
    : `${bad} isn't an image in an ECR repository named kado-pool-*, like 123456789012.dkr.ecr.us-east-1.amazonaws.com/kado-pool-gpu:1`;
};
