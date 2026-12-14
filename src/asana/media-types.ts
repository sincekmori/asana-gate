// Copyright 2026 Shinsuke Mori
// SPDX-License-Identifier: Apache-2.0

import { extname } from "node:path";

/**
 * Media types of common file extensions. Asana goes by the type a file is
 * uploaded with to decide whether to preview it or only offer it for
 * download, so an image sent as `application/octet-stream` shows no preview.
 */
const MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
	["avif", "image/avif"],
	["bmp", "image/bmp"],
	["gif", "image/gif"],
	["heic", "image/heic"],
	["jpeg", "image/jpeg"],
	["jpg", "image/jpeg"],
	["png", "image/png"],
	["svg", "image/svg+xml"],
	["tif", "image/tiff"],
	["tiff", "image/tiff"],
	["webp", "image/webp"],
	["pdf", "application/pdf"],
	["mov", "video/quicktime"],
	["mp4", "video/mp4"],
	["webm", "video/webm"],
	["m4a", "audio/mp4"],
	["mp3", "audio/mpeg"],
	["wav", "audio/wav"],
	["csv", "text/csv"],
	["md", "text/markdown"],
	["txt", "text/plain"],
	["json", "application/json"],
	["zip", "application/zip"],
	["doc", "application/msword"],
	["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
	["ppt", "application/vnd.ms-powerpoint"],
	["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
	["xls", "application/vnd.ms-excel"],
	["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
]);

/** The media type a file name's extension stands for, if it is a common one. */
function mediaTypeOf(name: string | undefined): string | undefined {
	return name === undefined ? undefined : MEDIA_TYPES.get(extname(name).slice(1).toLowerCase());
}

export { mediaTypeOf };
