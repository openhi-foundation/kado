import { describe, expect, it } from "bun:test";
import { S3ArtifactStore } from "../src/artifacts";
import { isOwnUpload } from "../src/screenshots";

describe("isOwnUpload", () => {
  const store = new S3ArtifactStore("bucket");
  const prefix = store.uploadPrefix("asg_1");

  it("takes a file directly under the store's upload prefix", () => {
    expect(prefix).toBe("s3://bucket/uploads/asg_1/");
    expect(isOwnUpload(`${prefix}up_1.json`, prefix)).toBe(true);
  });

  it("refuses a foreign prefix with a matching tail", () => {
    expect(isOwnUpload("s3://other/uploads/asg_1/up_1.json", prefix)).toBe(
      false,
    );
    expect(isOwnUpload("s3://bucket/x/uploads/asg_1/up_1.json", prefix)).toBe(
      false,
    );
  });

  it("refuses other assignments, climbing, nesting and no file", () => {
    expect(isOwnUpload("s3://bucket/uploads/asg_2/up_1.json", prefix)).toBe(
      false,
    );
    expect(isOwnUpload(`${prefix}../asg_2/up.json`, prefix)).toBe(false);
    expect(isOwnUpload(`${prefix}a/b.json`, prefix)).toBe(false);
    expect(isOwnUpload(`${prefix}//b.json`, prefix)).toBe(false);
    expect(isOwnUpload(prefix, prefix)).toBe(false);
  });
});
