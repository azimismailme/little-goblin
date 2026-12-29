# Attachments and Files

## Sub-features

Attach files and images to a message. The **Files** page lists the identity
files and the saved attachments.

## How to get to it (user POV)

The composer's **Add** (+) menu → **Attach a file**. **Files** is under the Goblin panel's
**Library** tab. Direct: `${URL}files`.

## Driving it with agent-browser

```sh
ab upload 'input[type=file]' /path/to/report.txt /path/to/pic.png
ab click 'button[aria-label="Send"]'
```

Proof: before the send, each file shows once above the text, never in it, and
Backspace at the start of the text removes the last one. Each file shows under
the text of the sent message, and `${URL}files` lists both with size and type. An empty file is refused
with "failed to upload: the file is empty" above the box. Open **SOUL.md** to
read it; **‹ Files** goes back.
