# FluidVoice's local API as the speech recogniser (spike, 2026-12-28)

The running FluidVoice app (1.6.16) can transcribe for the lobby with the model it already has loaded.
`POST http://127.0.0.1:47733/v1/audio/transcriptions` (multipart `file`, answers `{"text": …}`) matches the
page's `openai-batch` STT backend (`web/src/minimalBridge/speech/sttBackends.ts`), reached through an `http` endpoint of the bridge.
On a Mac with Cohere v2: 9.6 s of speech in 0.3 s.

- Off by default and no switch found in the app's source: `defaults write com.FluidApp.app LocalAPIEnabled -bool true`,
  then restart the app. No password. Left on on the machine it was tried on.
- Loopback only, and requests with `Origin` or another `Host` get 403: another machine must reach it through
  a bridge on the Mac, not a port forward.
- One transcription at a time, not queued: a second one gets 400 "Wait for the active … to finish" (tried). From the
  source, not tried: dictating while one runs shows "Dictation Unavailable", and a request during dictation or a
  meeting gets 400. The page retries, so 400 counts as "try again".
- The `model` and `language` fields are ignored; the app's selected model, dictionary and filler-word removal apply.
- No text-to-speech, and no streaming of uploaded audio (its SSE stream is for meetings it records itself).
- Live text comes from it all the same, by uploading the audio so far again and again (one request at a
  time). Tried with the legacy Rust bridge (removed 2026-12-30) and `say` audio over two minutes: a new line about every 0.8 s, the final text 2 s after the end.
  The page's backend does the same (`previews`), not tried with FluidVoice.
