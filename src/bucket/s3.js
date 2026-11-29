import { createHmac, createHash } from "node:crypto";
import { createStorage } from "@cocreate/disk";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const hmac = (key, value, encoding) =>
	createHmac("sha256", key).update(value).digest(encoding);
const encodePath = (value) =>
	value
		.split("/")
		.map((segment) =>
			encodeURIComponent(segment).replace(
				/[!'()*]/g,
				(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
			)
		)
		.join("/");
const xmlDecode = (value) =>
	value
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'");

function tagValues(xml, tag) {
	return [
		...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))
	].map((match) => xmlDecode(match[1]));
}

function commonPrefixValues(xml) {
	return [
		...xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)
	].flatMap((match) => tagValues(match[1], "Prefix"));
}

function credentialsFrom(options) {
	const credentials = options.credentials ?? {
		accessKeyId: process.env.AWS_ACCESS_KEY_ID,
		secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
		sessionToken: process.env.AWS_SESSION_TOKEN
	};
	if (!credentials?.accessKeyId || !credentials?.secretAccessKey)
		throw new Error(
			"S3 requires credentials.accessKeyId and credentials.secretAccessKey, or AWS credential environment variables"
		);
	return credentials;
}

function signRequest({ method, url, headers, body, region, credentials, now }) {
	const date = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
	const day = date.slice(0, 8);
	const payloadHash = sha256(body ?? "");
	headers.set("host", url.host);
	headers.set("x-amz-date", date);
	headers.set("x-amz-content-sha256", payloadHash);
	if (credentials.sessionToken)
		headers.set("x-amz-security-token", credentials.sessionToken);

	const canonicalHeaders = [...headers.entries()]
		.map(([key, value]) => [
			key.toLowerCase(),
			value.trim().replace(/\s+/g, " ")
		])
		.sort(([a], [b]) => a.localeCompare(b));
	const signedHeaders = canonicalHeaders.map(([key]) => key).join(";");
	const headerBlock = canonicalHeaders
		.map(([key, value]) => `${key}:${value}\n`)
		.join("");
	const query = [...url.searchParams.entries()]
		.sort(
			([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv)
		)
		.map(
			([key, value]) =>
				`${encodeURIComponent(key)}=${encodeURIComponent(value)}`
		)
		.join("&");
	const canonical = [
		method,
		url.pathname,
		query,
		headerBlock,
		signedHeaders,
		payloadHash
	].join("\n");
	const scope = `${day}/${region}/s3/aws4_request`;
	const toSign = ["AWS4-HMAC-SHA256", date, scope, sha256(canonical)].join(
		"\n"
	);
	const dateKey = hmac(`AWS4${credentials.secretAccessKey}`, day);
	const regionKey = hmac(dateKey, region);
	const serviceKey = hmac(regionKey, "s3");
	const signingKey = hmac(serviceKey, "aws4_request");
	const signature = hmac(signingKey, toSign, "hex");
	headers.set(
		"authorization",
		`AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
	);
}

/**
 * Initialize an S3-compatible persistence adapter using Node's native fetch.
 * Writes are direct object PUTs; the shared Disk queue coalesces superseded paths.
 * Options: bucket, region, endpoint, prefix, credentials, fetch, concurrency,
 * forcePathStyle, signing, and onError. The prefix is always isolated for clear().
 */
export function init(options = {}) {
	const bucket = options.bucket;
	if (typeof bucket !== "string" || !bucket.trim())
		throw new TypeError("S3 bucket is required");
	const region = options.region ?? "us-east-1";
	const endpoint = new URL(
		options.endpoint ?? `https://s3.${region}.amazonaws.com`
	);
	const prefix =
		(options.prefix ?? "CoCreateDB/").replace(/^\/+|\/+$/g, "") + "/";
	const fetch = options.fetch ?? globalThis.fetch;
	if (typeof fetch !== "function")
		throw new Error(
			"S3 adapter requires Node.js with global fetch support"
		);
	const signing = options.signing !== false;
	const credentials = signing ? credentialsFrom(options) : undefined;
	const clearConcurrency =
		options.clearConcurrency ?? options.concurrency ?? 16;
	if (!Number.isInteger(clearConcurrency) || clearConcurrency < 1)
		throw new TypeError("S3 clear concurrency must be a positive integer");
	const pathStyle = options.forcePathStyle ?? !!options.endpoint;
	const baseUrl = new URL(endpoint);
	if (pathStyle)
		baseUrl.pathname = `${baseUrl.pathname.replace(/\/$/, "")}/${encodeURIComponent(bucket)}/`;
	else baseUrl.hostname = `${bucket}.${baseUrl.hostname}`;

	function objectUrl(path = "") {
		const key = `${prefix}${path}`;
		const url = new URL(baseUrl);
		url.pathname += encodePath(key);
		return url;
	}

	function bucketUrl() {
		const url = new URL(baseUrl);
		url.pathname = url.pathname.slice(0, url.pathname.length - 1);
		return url;
	}

	async function request(method, url, body, headers = new Headers()) {
		if (body !== undefined && !headers.has("content-type"))
			headers.set("content-type", "application/octet-stream");
		if (signing)
			signRequest({
				method,
				url,
				headers,
				body,
				region,
				credentials,
				now: new Date()
			});
		const response = await fetch(url, { method, headers, body });
		if (response.ok) return response;
		const text = await response.text();
		const error = new Error(
			`S3 ${method} ${url.pathname} failed (${response.status}): ${text}`
		);
		error.status = response.status;
		error.code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
		throw error;
	}

	async function list(prefixPath, delimiter) {
		const output = [];
		let token;
		do {
			const url = bucketUrl();
			url.searchParams.set("list-type", "2");
			url.searchParams.set("prefix", `${prefix}${prefixPath}`);
			url.searchParams.set("encoding-type", "url");
			if (delimiter) url.searchParams.set("delimiter", delimiter);
			if (token) url.searchParams.set("continuation-token", token);
			const response = await request("GET", url);
			const xml = await response.text();
			for (const key of tagValues(xml, "Key"))
				output.push(decodeURIComponent(key));
			for (const child of commonPrefixValues(xml))
				output.push(decodeURIComponent(child));
			token = tagValues(xml, "NextContinuationToken")[0];
			if (tagValues(xml, "IsTruncated")[0] !== "true") token = undefined;
		} while (token);
		return output;
	}

	async function access(request, path) {
		const { operation } = request;
		if (operation === "clear") {
			const keys = await list("", undefined);
			for (
				let index = 0;
				index < keys.length;
				index += clearConcurrency
			) {
				await Promise.all(
					keys
						.slice(index, index + clearConcurrency)
						.map((key) =>
							deleteObject(objectUrl(key.slice(prefix.length)))
						)
				);
			}
			return true;
		}
		if (operation === "list") {
			const keys = await list(
				path ? `${path.replace(/\/$/, "")}/` : "",
				"/"
			);
			return keys.map((key) =>
				key
					.slice(
						prefix.length +
							(path ? path.replace(/\/$/, "").length + 1 : 0)
					)
					.replace(/\/$/, "")
			);
		}
		const url = objectUrl(path);
		if (operation === "write") {
			const body =
				typeof request.data === "string" ||
				request.data instanceof Blob ||
				ArrayBuffer.isView(request.data) ||
				request.data instanceof ArrayBuffer
					? request.data
					: JSON.stringify(request.data);
			await requestWithStatus("PUT", url, body);
			return true;
		}
		if (operation === "read") {
			try {
				return await (await requestWithStatus("GET", url)).text();
			} catch (error) {
				if (error.status === 404 || error.code === "NoSuchKey")
					return undefined;
				throw error;
			}
		}
		if (operation === "delete") {
			try {
				await requestWithStatus("DELETE", url);
				return true;
			} catch (error) {
				if (error.status === 404) return true;
				throw error;
			}
		}
		if (operation === "has") {
			try {
				await requestWithStatus("HEAD", url);
				return true;
			} catch (error) {
				if (error.status === 404) return false;
				throw error;
			}
		}
		throw new Error(`Unsupported S3 operation: ${operation}`);
	}

	async function requestWithStatus(method, url, body) {
		try {
			return await request(method, url, body);
		} catch (error) {
			// S3-compatible services may use either HTTP status or XML error code.
			if (error.status === 404) error.code ??= "NotFound";
			throw error;
		}
	}

	async function deleteObject(url) {
		await requestWithStatus("DELETE", url);
	}

	return createStorage(access, options);
}

export const testConfig = Object.freeze({
	bucket: "db-version-01",
	region: "us-east-1",
	prefix: "CoCreateDB/"
});

export default { init, testConfig };
