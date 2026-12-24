import { MEDIA_MODELS } from "@stella/contracts/media-models";

export const renderMediaDocsOverview = (): string => `# Stella media API

Run Stella's media models (images, video, music, speech, transcription, 3D)
on the user's Stella account. Inside Stella, agents call them as tools in
\`code\` (\`tools.media_models()\`, \`tools.media_generate({ model, input })\`,
\`tools.media_job({ jobId })\`); the HTTP API below is what they call.

## One catalog, not separate operation pages

This is the canonical overview at https://stella.sh/docs/media. The old
category pages under /docs/media/ (images, video, audio, music, 3d) are retired.
The model list below is generated from packages/contracts/media-models.ts,
the same catalog used by Stella's media API and tools; do not maintain a separate
list of operation aliases. Follow each model's linked schema for current fields.

## Models

${MEDIA_MODELS.map((model) => `- \`${model.id}\` (${model.kind}): ${model.does}\n  Input and output: ${model.docsUrl}`).join("\n")}

The current list is also served at \`GET <stella-api>/api/media/v1/models\`.

## Video

Muse Video 2 (\`meta/muse-video-2\`) makes every video: 720p with sound, 4 to
30 seconds, in 16:9, 9:16, 1:1, 4:3, 3:4 or 21:9.

\`\`\`
{
  "prompt": "The cat from @Image1 turns to the camera and meows.",
  "duration": 8,                 // whole seconds, default 5
  "ratio": "9:16",               // default: the shape of the clip or first frame, else 16:9
  "image_url": "https://...",    // optional: the exact first frame
  "end_image_url": "https://...",// optional: the exact last frame
  "reference_images": [{ "image_url": "https://..." }],  // optional
  "reference_videos": [{ "video_url": "https://..." }],  // optional: a clip to edit or follow
  "reference_audios": [{ "audio_url": "https://..." }],  // optional: a voice or music
  "previous_video": { "video_url": "https://..." }       // optional: a clip to continue
}
\`\`\`

Up to 20 pictures (first and last frame included), 5 clips and 5 sounds. Name
each reference in the prompt and say what it is for: \`@Image1\`, \`@Video1\`,
\`@Audio1\`, counted in the order given. To edit a clip, pass it in
reference_videos and say what changes. previous_video continues a clip from its
last frame and returns only the new footage.

A clip passed in must be MP4 or MOV at exactly 24 fps, with no rotation flag,
sized 1280x720, 720x1280, 960x720, 720x960, 720x720 or 1680x720, at least 4
seconds long, up to 50 MB, and 30 seconds together. Convert others first, for
example:

\`\`\`
ffmpeg -i in.mov -vf "scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,fps=24" out.mp4
\`\`\`

Video needs the video_generation plan capability and usage budget. It costs
$0.08 per second of video made and per second of clips passed in. Meta's content
rules apply; a refused video costs nothing and the error says why. When many
people make videos at once, a job stays \`queued\` until there is room.

The earlier MiniMax H3 Max ids still work and are made with Muse Video 2.
## Start a job

\`\`\`
POST <stella-api>/api/media/v1/generate
Content-Type: application/json
Authorization: Bearer <stella-session-token>
Idempotency-Key: <optional; a retry with the same key and body reattaches>

{ "model": "<model id>", "input": { ...the model's own input... } }
\`\`\`

\`<stella-api>\` is the Stella backend the user is signed in to; reuse their
session token. \`input\` is exactly what the model's page (for video, the section above) documents, with its
field names and values; Stella does not rename or fill in anything. A file can
be an http(s) URL or a \`data:<mime>;base64,...\` URI anywhere in \`input\` (the
whole body is limited to 24 MB); data URIs are stored and passed on as URLs.

Answer (202): \`{ "jobId": "...", "model": "...", "status": "queued" }\`.

## Watch it

\`GET <stella-api>/api/media/v1/job?jobId=<jobId>\` until \`status\` is
\`succeeded\`, \`failed\` or \`canceled\`. A succeeded job's \`output\` is the
model's own output, with every file \`url\` replaced by a signed copy Stella
keeps (valid for an hour from each read). A failed job's \`error.message\` is the
model's complaint, which says what to change in the input.

Cancel: \`DELETE <stella-api>/api/media/v1/job\` with the job's
\`Idempotency-Key\`.

## Errors

- 400: unknown model, or the model refused the input (the message says why).
- 401 \`auth_required\`: the user is signed out. Show them \`action\`, then retry.
- 402 \`CAPABILITY_REQUIRED\`: their plan does not include this kind of media.
- 429: their usage limit or the request rate is reached; \`retryAfterMs\` says when.
`;
