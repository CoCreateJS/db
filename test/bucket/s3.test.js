import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import S3 from "../../src/bucket/s3.js";

async function fixture() {
	const objects = new Map([["outside/keep.txt", "keep"]]);
	const requests = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = Buffer.concat(chunks).toString();
		const url = new URL(req.url, "http://localhost");
		const key = decodeURIComponent(
			url.pathname.replace(/^\/test-bucket\//, "")
		);
		requests.push({
			method: req.method,
			key,
			authorization: req.headers.authorization
		});

		if (url.searchParams.get("list-type") === "2") {
			const prefix = url.searchParams.get("prefix") ?? "";
			const delimiter = url.searchParams.get("delimiter");
			const contents = [...objects.keys()].filter((item) =>
				item.startsWith(prefix)
			);
			const childPrefixes = new Set();
			const keys = [];
			for (const item of contents) {
				const remainder = item.slice(prefix.length);
				const delimiterIndex = delimiter
					? remainder.indexOf(delimiter)
					: -1;
				if (delimiterIndex >= 0)
					childPrefixes.add(
						prefix + remainder.slice(0, delimiterIndex + 1)
					);
				else keys.push(item);
			}
			res.writeHead(200, { "content-type": "application/xml" });
			res.end(
				`<ListBucketResult><Prefix>${encodeURIComponent(prefix)}</Prefix><IsTruncated>false</IsTruncated>${keys.map((item) => `<Contents><Key>${encodeURIComponent(item)}</Key></Contents>`).join("")}${[...childPrefixes].map((item) => `<CommonPrefixes><Prefix>${encodeURIComponent(item)}</Prefix></CommonPrefixes>`).join("")}</ListBucketResult>`
			);
			return;
		}

		if (req.method === "PUT") {
			objects.set(key, body);
			res.writeHead(200).end();
			return;
		}
		if (req.method === "GET") {
			if (!objects.has(key)) {
				res.writeHead(404).end("<Code>NoSuchKey</Code>");
				return;
			}
			res.writeHead(200).end(objects.get(key));
			return;
		}
		if (req.method === "HEAD") {
			res.writeHead(objects.has(key) ? 200 : 404).end();
			return;
		}
		if (req.method === "DELETE") {
			objects.delete(key);
			res.writeHead(204).end();
			return;
		}
		res.writeHead(405).end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address();
	const storage = S3.init({
		bucket: "test-bucket",
		endpoint: `http://127.0.0.1:${port}`,
		prefix: "cocreatedb/",
		credentials: {
			accessKeyId: "test-key",
			secretAccessKey: "test-secret"
		},
		onError: (error) => {
			throw error;
		}
	});
	return {
		objects,
		requests,
		storage,
		close: () => new Promise((resolve) => server.close(resolve))
	};
}

test("S3 adapter signs requests and maps the disk persistence operations", async () => {
	const f = await fixture();
	try {
		const identity = { organization_id: "org-1", primary: "tree-1", uuid: "tree-1" };
		const written = f.storage.execute({
			operation: "write",
			kind: "branch",
			...identity,
			data: '{"ok":true}'
		});
		assert.deepEqual(written, { accepted: true, superseded: false });
		await f.storage.idle();

		assert.equal(
			await f.storage.execute({
				operation: "read",
				kind: "branch",
			...identity,
			}),
			'{"ok":true}'
		);
		assert.equal(
			await f.storage.execute({ operation: "has", kind: "branch", ...identity }),
			true
		);
		assert.deepEqual(
			await f.storage.execute({
				operation: "list",
				kind: "directory",
				path: "org-1/branch"
			}),
			["tree-1.json"]
		);
		assert.ok(
			f.requests.every((request) =>
				request.authorization?.startsWith("AWS4-HMAC-SHA256 ")
			)
		);

		await f.storage.execute({ operation: "delete", kind: "branch", ...identity });
		await f.storage.idle();
		assert.equal(
			await f.storage.execute({ operation: "has", kind: "branch", ...identity }),
			false
		);
	} finally {
		await f.close();
	}
});

test("S3 clear only removes objects under the adapter prefix", async () => {
	const f = await fixture();
	try {
		f.objects.set("cocreatedb/org-1/leaves/a.json", "a");
		f.objects.set("other/org-2/leaves/b.json", "b");
		await f.storage.execute({ operation: "clear", kind: "directory" });
		assert.deepEqual(
			[...f.objects.keys()],
			["outside/keep.txt", "other/org-2/leaves/b.json"]
		);
	} finally {
		await f.close();
	}
});
