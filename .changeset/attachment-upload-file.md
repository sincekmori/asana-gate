---
"asana-gate": minor
---

`asana-gate attachment create --file <path>` uploads a local file, read relative to `-C`, under its own name unless `--file-name` gives another; the command line used to take the content only as base64 in an argument, which Linux caps at 128KiB, so about 96KB of file.
A file larger than the 100MB Asana takes is refused before it is read.
The MCP tool has no such input and still takes the content as base64, since a server that read the paths its client names would let an agent send Asana any file the server can read.
An upload now goes with the media type its file name's extension stands for unless `content_type` names one, since Asana decides from it whether to preview a file or only offer it for download; it used to go as `application/octet-stream`, so an uploaded image showed no preview.
