/** S3 implementation of the ObjectStorage seam (the R2-bucket shape the
 * consumer/summariser/products logic is written against). */
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { ListedObjects, ObjectStorage, StoredObject } from "./env";

export function createObjectStorage(bucket: string): ObjectStorage {
  // Path-style keeps virtual-host addressing out of the way on LocalStack.
  const s3 = new S3Client({ forcePathStyle: true });
  return {
    async list({ prefix, delimiter, cursor }): Promise<ListedObjects> {
      const page = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          Delimiter: delimiter,
          ContinuationToken: cursor,
        }),
      );
      return {
        objects: (page.Contents ?? []).map((o) => ({ key: o.Key! })),
        delimitedPrefixes: (page.CommonPrefixes ?? []).map((p) => p.Prefix!),
        truncated: page.IsTruncated ?? false,
        cursor: page.NextContinuationToken,
      };
    },
    async get(key): Promise<StoredObject | null> {
      try {
        const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        const bytes = await object.Body!.transformToByteArray();
        return {
          text: async () => new TextDecoder().decode(bytes),
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
        };
      } catch (err) {
        if ((err as Error).name === "NoSuchKey") return null;
        throw err;
      }
    },
    async put(key, body, opts): Promise<void> {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: typeof body === "string" ? body : new Uint8Array(body as ArrayBuffer),
          ContentType: opts?.contentType,
        }),
      );
    },
    async delete(keys): Promise<void> {
      if (keys.length === 0) return;
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys.map((key) => ({ Key: key })) },
        }),
      );
    },
  };
}
