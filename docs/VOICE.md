# `lexicon voice`: local push-to-talk dictation

A minimal, fully local dictation path for people who do not want a dictation app.
It exists so the lexicon can be used end to end without Wispr Flow or Superwhisper,
and so a hotkey can drop corrected text into whatever is focused. It is not a
dictation product: no floating UI, no streaming, no voice commands, no per-app
modes. If you already run Wispr Flow, Superwhisper, MacWhisper or the macOS
dictation, keep using it and feed the lexicon into it with `lexicon export`; their
UX is better than this and will stay better. `lexicon voice` is the fallback and
the test bench.

## How it works

```
microphone -> ffmpeg (16 kHz mono s16 WAV) -> whisper.cpp (--prompt <canonicals>) -> normalize() -> stdout | clipboard | Cmd+V
```

1. **Record.** `ffmpeg` captures the default input device to a 16 kHz mono PCM WAV,
   the format whisper.cpp expects. macOS uses `-f avfoundation -i ":default"`,
   Linux `-f pulse -i default` (ALSA when ffmpeg has no pulse demuxer), Windows
   `-f dshow -i audio=<device>`.
2. **Transcribe.** `whisper-cli` runs on the WAV with `-nt -np -oj` and, unless
   `--no-prompt`, a comma-separated `--prompt` of canonical spellings from your
   merged lexicon, capped at 100 names and an estimated 223 prompt tokens. Voice
   gives terms from the trusted active project first claim on that budget, then
   fills the remaining space with global terms. An untrusted or changed project
   is not used. Whisper biases toward
   spellings it sees in the prompt; on the audio benchmark that alone lifts
   `base.en` term recall from 42% to 67% (see below). Bracketed tags like
   `[BLANK_AUDIO]` and noise annotations like `(applause)` are stripped. See
   [transcript cleaning](transcript-cleaning-scope.md) for the exact cleaning
   behavior, including starred text. whisper-cli
   gets 2 minutes plus 10 seconds per second of audio; past that it is stopped and the
   capture is kept. Ctrl-C while it runs stops it and keeps the capture as well; both
   name the file.
3. **Correct.** `normalize()` applies the lexicon (alias, phonetic, fuzzy) to what
   Whisper wrote. Matched terms get a `hits` bump like every other entry point.
   With no terms in the lexicon yet, stderr says `nothing was corrected` and how
   to add one (`lexicon setup` or `lexicon learn <heard> <meant>`).
4. **Output.** The corrected text goes to stdout (default), the clipboard (`--copy`),
   or the frontmost app (`--paste`: copy plus an AppleScript Cmd+V, macOS only for
   now; elsewhere it falls back to `--copy` with a notice). `--json` prints
   `{ ok: true, raw, output, replacements, summary, model, seconds, ms: { record, transcribe, normalize } }`,
   and every failure, a bad flag included, prints `{ ok: false, error, nextStep?, code }`
   with `code` the exit code. When a transcript was made but not delivered (nothing
   heard, a failed copy or a failed `--paste`), those failure keys are laid over the
   full result, so `raw` and `output` are still there. `--quiet` drops the status lines
   on stderr (corrections made, download progress); errors are still printed.
5. **Remember.** Each transcription appends `{ at, raw, output, model, ms }` to
   `~/.config/lexicon/voice/history.jsonl` (newest 1000 lines and at most 4 MB kept,
   written 0600 since it holds everything you dictated). The raw/output pairs
   are the material for `lexicon learn` and future alias suggestions; `--no-history`
   opts out.

Exit codes: `0` ok, `1` error, `2` ffmpeg or whisper-cli missing (with an install
hint), `3` nothing heard. `--status` exits `0` while a toggle recording is running
and `1` when idle, so scripts can branch on it. A recorded pid counts only while it
still runs the recorder on that capture (its command line is checked, as the stop
press does), so a pid the system handed to another program reads as idle. `--toggle`, `--status` and
`--list-devices` are separate modes: passing two of them exits `1` and names both.
`--status` and `--list-devices` record nothing, so a recording flag with them
(`--seconds`, `--device`, `--model`, `--lang`, `--translate`, `--no-prompt`,
`--no-history`, `--copy`, `--paste`) exits `1` and names the flag.

## Install

```bash
brew install ffmpeg whisper-cpp          # macOS
sudo apt install ffmpeg                  # Linux, then build whisper.cpp and set LEXICON_WHISPER_BIN
winget install Gyan.FFmpeg               # Windows, then set LEXICON_WHISPER_BIN to whisper-cli.exe
lexicon doctor                           # shows whisper-cli, ffmpeg, the model and the mic-permission note
```

`whisper-cli` is found on `PATH` (also as `whisper-cpp`), then in `/opt/homebrew/bin`,
`/usr/local/bin` and `/usr/bin` because hotkey launchers usually run with a minimal `PATH`.
`LEXICON_WHISPER_BIN` points at any binary, including `main` from a whisper.cpp
checkout; `LEXICON_FFMPEG_BIN` does the same for ffmpeg.

### First-run model download

`--model` defaults to `base.en`. A model name maps to `ggml-<name>.bin` under
`~/.config/lexicon/models/` (override with `LEXICON_WHISPER_MODELS`, an absolute directory
or one starting with `~/`; a relative value is refused, since it would name a different
directory in every working directory); a repo checkout
also looks in `bench/audio/models/` so the benchmark's download is reused. A missing
named model is fetched from
`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-<name>.bin` with a
progress line on stderr (`base.en` is 148 MB, `small.en` 488 MB). A name Hugging Face answers 404 for (a misspelt `--model`) is said to be no whisper model, with names that exist. A model file that is
already there is used only when it starts with the ggml magic bytes: an empty file or a
saved error page is downloaded again (a named model) or refused before recording (a
`--model` path), and `lexicon doctor` warns about it.

Lexicon ships no table of known-good model hashes: none it could check offline, and the
files on Hugging Face can be replaced. Instead each download is checked against the
sha256 Hugging Face sends for the file (`X-Linked-Etag`) when it sends one, and its
sha256 is recorded beside it (`ggml-<name>.bin.sha256.json`). A later run hashes the
model again only when its size or modification time moved; a model whose bytes changed
is refused with both ways out (delete it to download it again, or delete the record to
keep it as it is) and is never downloaded over, since it may be one you put there. A
model Lexicon did not download (a `--model` path, the benchmark's copy) is not checked. `--model /path/to/ggml-x.bin`
uses a file directly and never downloads; a path that does not exist exits `1`
before anything is recorded.

### Microphone permission (macOS)

macOS attributes the microphone to the app that launched the recorder, so the
**terminal, Raycast, Hammerspoon or whatever runs `lexicon voice`** must be allowed
under System Settings > Privacy & Security > Microphone. The first recording from a
new launcher triggers the permission prompt; until it is granted ffmpeg exits without
opening its output, so nothing is recorded and `lexicon voice` reports
"the recorder ... stopped on its own and left no audio", quotes ffmpeg's own last
line, and prints this hint. `--paste` additionally needs Accessibility permission for
the same app (it sends a keystroke).

## Usage

```bash
lexicon voice                            # record until Enter or Ctrl-C, print corrected text
lexicon voice --seconds 5                # fixed length
lexicon voice --copy                     # also on the clipboard
lexicon voice --paste                    # copy and Cmd+V into the frontmost app (macOS)
lexicon voice --json                     # machine-readable result
lexicon voice --model small.en           # slower, more accurate (downloaded on first use)
lexicon voice --device "External Microphone"   # by name or index; see --list-devices
lexicon voice --list-devices
lexicon voice --lang de --translate      # non-English audio, English text
lexicon voice --no-prompt --no-history
lexicon voice --quiet                    # no status lines on stderr, for launchers
```

### Hotkey mode: `--toggle`

One command that starts on the first press and stops on the second, so a single
hotkey is push-to-talk:

```bash
lexicon voice --toggle --paste           # press once: "recording"; press again: text is pasted
lexicon voice --status                   # "recording since <time>" (exit 0) or "idle" (exit 1)
```

With `--json`, `--status` prints `{ ok: true, recording: true, since, pid }` while a
recording runs and `{ ok: false, recording: false }` when idle: `ok` follows the exit
code, as `lexicon serve --status --json` does, and an idle answer carries no `error`.
With `--toggle --json`, the press that starts prints `{"status":"recording"}` and the
press that stops prints the usual result document.

The first call spawns ffmpeg detached, writes
`~/.config/lexicon/voice/recording.json` (`{ pid, wav, startedAt }`), prints
`recording` and exits immediately. The second call takes the state file, stops that
pid, waits up to 3 s, transcribes, outputs, and removes the WAV. The recorded length
reported in `--json` and in `history.jsonl` is wall clock for a recording this command
stopped, and the audio's own length (bytes over 32000 a second) for one that had
already ended on its own.

Each press reads its own flags. The press that starts records with its `--device`
and `--seconds` (and refuses a `--model` path that is not there); the press that
stops transcribes and delivers with its own `--model`, `--lang`, `--translate`,
`--no-prompt`, `--no-history`, `--copy` and `--paste`. `--json` shapes each press's
own output. Nothing from the first press is remembered, so a `--paste` given only to
the start press is not applied: bind one command line with every flag to the hotkey
and both presses run it.

Stopping differs by platform. On macOS and Linux the recorder gets SIGINT and ffmpeg
finalizes the WAV header on its way out. Windows has no equivalent: Node maps every
signal to `TerminateProcess`, and a detached recorder stopped by a different process
shares no console, so there is nothing to deliver a real interrupt through. The
recorder is killed outright and the header is left unfinalized. The recording itself
survives, because ffmpeg runs with `-flush_packets 1` and the transcriber validates
the container rather than trusting the header: measured on macOS with ffmpeg 9.0.2, a
SIGKILL and a SIGINT at the same point left the same 112,640 bytes of audio and
differed only in the header. What is lost on Windows is whatever the input device was
still holding. `ffmpegRecordArgs` passes no `-audio_buffer_size`, so dshow uses the
device's default, which ffmpeg documents as typically a multiple of 500 ms: budget
half a second or so off the end of each toggle, not "a fraction of a second". Nothing
here has measured it, because dshow does not exist off Windows.

A forgotten recording stops itself after 10 minutes (`-t 600`), and `--seconds` with
`--toggle` is capped there too: a longer value exits `1` before anything records. **That is a finished
recording, not a mess to clear up**: the next press finds a pid that is gone, looks at
the WAV, and transcribes it like any other.

Two things about that pid are worth knowing, because a pid is a weaker handle than it
looks. It is unique only while its process lives, so a stale state file plus a number the
system has since handed to something else would send the stop signal to a stranger. Before
signalling, the toggle asks what the pid is actually running and expects an ffmpeg writing
this capture: writing it, not merely naming it, so a conversion job of your own that reads
the capture is never mistaken for the recorder. And if a start spawned ffmpeg but died
before writing the pid down, the recorder is found in the process table by the capture it
is writing, stopped, and its audio transcribed, rather than left running to the end of its
ten minutes while a second recorder competes for the microphone.

Neither check is allowed to cost you a recording when it comes back unsure.

- A per-pid lookup that says "this is not your recorder" about a pid that is still
  alive is only a command line read back, and a command line can be read back wrong.
  The process table is asked who is writing the capture; if it names a process, that
  one is stopped properly. If it cannot say, the capture is transcribed and then
  **kept**, so a recorder nothing recognised is not left writing into a deleted file.
- A process table that could not be read at all is not the same answer as an empty
  one. On a host with no `ps` that is the normal reply to every press, and reading it
  as "nothing is running" used to abandon minutes of live audio and start a second
  recorder on top of it. The capture is transcribed and kept instead, and no second
  recorder starts.

A recorder that crashed partway, whose header ffmpeg never finalized, is transcribed the
same way. A recorder that left nothing usable (no microphone permission, so ffmpeg never
opened its output) is reported with ffmpeg's own last lines instead of silently starting
another doomed recording, and the command exits 1.

Two presses that arrive together deliver one recording, not two. The start half has
always claimed the state file exclusively, and the stop half claims it the same way: of
two presses exactly one goes on to stop the recorder and transcribe, and the other prints
`stopping` (`{"status":"stopping"}` with `--json`) and exits 0. Without that, one thing said arrived as two paste keystrokes and
two lines of history.

Nothing deletes a capture that holds bytes. A WAV is removed when whisper has read
something out of it, and when it is empty (the placeholder a start creates before ffmpeg
runs). An empty transcript is not "nothing was said": a wrong `--lang`, or a model too
small for the speaker, reaches exit 3 and `(nothing heard)` by exactly the same route as
silence, so the audio is kept and the message names the file. A capture this command
refuses to transcribe is kept too, because a refusal is a parser's opinion about a
container and the audio is the user's. Those kept captures add up, and nothing here
deletes them for you: a start sweeps away only what cannot hold audio (zero-byte
captures) and then says how many recordings are still sitting in `voice/` and how much
space they take. ffmpeg's stderr for a toggle recording goes to `voice/recorder.log`, which each start empties, so it holds the current recording's output only.

### Hotkey recipes

All of them call the same command; pick the launcher you already have. Give that
launcher Microphone (and, for `--paste`, Accessibility) permission.

**Raycast script command** (`~/raycast-scripts/dictate.sh`, then bind a hotkey in Raycast):

```bash
#!/bin/bash
# @raycast.schemaVersion 1
# @raycast.title Dictate (lexicon)
# @raycast.mode silent
# @raycast.packageName Lexicon
export PATH="/opt/homebrew/bin:$PATH"
lexicon voice --toggle --paste --quiet
```

**Hammerspoon** (`~/.hammerspoon/init.lua`):

```lua
hs.hotkey.bind({"ctrl", "alt"}, "space", function()
  hs.task.new("/opt/homebrew/bin/lexicon", function(code, out, err)
    if out:match("^recording") then hs.alert.show("Recording...") end
    if code ~= 0 and code ~= 3 then hs.alert.show("lexicon voice: " .. err) end
  end, {"voice", "--toggle", "--paste", "--quiet"}):start()
end)
```

**Karabiner-Elements** (`complex_modifications`, right Option as push-to-talk):

```json
{
  "description": "Right Option: lexicon voice toggle",
  "manipulators": [{
    "type": "basic",
    "from": { "key_code": "right_option", "modifiers": { "optional": ["any"] } },
    "to": [{ "shell_command": "/opt/homebrew/bin/lexicon voice --toggle --paste --quiet" }]
  }]
}
```

**AutoHotkey** (Windows; `--paste` falls back to `--copy`, so the script pastes):

```ahk
^!Space::
    RunWait, lexicon voice --toggle --copy --quiet, , Hide, pid
    if (ErrorLevel = 0)
        Send, ^v
return
```

**GNOME** (Settings > Keyboard > Custom Shortcuts, command
`sh -c 'lexicon voice --toggle --copy --quiet && wtype -M ctrl v -m ctrl'`; use
`xdotool key ctrl+v` on X11).

### Latency

Numbers from `docs/BENCHMARK.md` (macOS TTS clips, M5 Max, whisper.cpp with Metal):
the four benchmark passes over 330 clips took 19 s (`base.en`), 25 s (`base.en` with
prompt), 42 s (`small.en`) and 50 s (`small.en` with prompt), so roughly 0.06 s and
0.15 s of transcription per short sentence. On the 3 s check clip used while
building this command, `base.en` transcribed in about 0.2 s and `small.en` in about
0.35 s; `normalize()` is under 5 ms. Add ffmpeg start-up and the 3 s stop grace in
toggle mode (usually well under 0.5 s in practice, ffmpeg exits as soon as it
flushes). Expect a hotkey round trip of about one second with `base.en`.

Accuracy from the same benchmark, over the 279 proper nouns in those clips: `base.en`
spelled 42% of lexicon terms right on its own, 67% with the prompt, 90% with prompt
plus lexicon (83% with the lexicon but no prompt); `small.en` 46% / 76% / 96% (91%
with the lexicon but no prompt).
`base.en` is the default because it is the fastest model that is good enough once
the lexicon runs after it; switch to `small.en` if you dictate a lot of ordinary
vocabulary Whisper gets wrong, since the lexicon cannot fix words it does not know.

## Caveats

- Whisper hallucinates on silence ("You", "Thank you."). A recording with no speech
  may therefore print a word instead of "(nothing heard)"; exit 3 fires only when the
  transcript is empty after tag stripping. Exit 3 does not delete the recording: the
  audio is kept and named, since a wrong `--lang` or an undersized model looks
  identical to silence from here.
- Whisper is not deterministic across runs on the same audio; the same clip produced
  "Kuper Nettie's" once and "Kubernettys" the next time. The lexicon catches the
  first (phonetic) and not the second. That is exactly what `history.jsonl` is for:
  `lexicon learn Kubernettys Kubernetes`.
- The macOS capture path is the tested one. `-f pulse` (with the ALSA fallback) on
  Linux and `-f dshow` on Windows are implemented and unit-tested with injected
  processes, but neither has met a real microphone: no CI runner has audio hardware.
  Expect to have to name your device with `--device` on those platforms, and see
  [PLATFORMS.md](PLATFORMS.md).
- `--paste` is macOS only (AppleScript Cmd+V). Elsewhere the text is copied and a
  notice is printed; wire the paste keystroke in the launcher as shown above.
- No streaming: nothing appears until you stop. For long dictation a real dictation
  app is a better fit.

## See also

- [EXPORTS.md](EXPORTS.md) covers Wispr Flow and Superwhisper, which are nicer dictation apps to export into.
- [SUGGEST.md](SUGGEST.md) mines the history this command writes for what to add next.
- [MATCHING.md](MATCHING.md) explains the corrections applied to each transcript.

Back to [the docs index](README.md).
