# Lumi

A local AI app for Windows. Chat with AI models, roleplay with characters, generate and edit pictures, let a coding
helper work on your files, and train your own image styles (LoRAs). The models run on your own PC. Lumi needs no account,
and your chats and pictures aren't uploaded anywhere. It goes online only to search for and download models or tools.

You can also [use Lumi from your phone](#use-lumi-from-your-phone) while your PC does the work.

Lumi is made for all ages. It checks what you write, what the models answer and the pictures they make, and holds back
anything sexual, gory, hateful or dangerous that it finds. The checks can't be turned off, but no check catches
everything.

## Disclaimer

Lumi runs models that you choose and download yourself. Models can get things wrong, and the Code tab can edit files
and run commands on your PC. You're responsible for how you use Lumi, including what the models generate, any changes
made to your files, and anything you share. Lumi is provided as-is, with no warranty. See [License](#license).

## Requirements

- Windows 10 or 11
- [Python](https://www.python.org/downloads/) 3.11 or newer (tick **Add python.exe to PATH** in the installer)
- [Ollama](https://ollama.com/download) for running chat models (the setup can install it for you)
- [ComfyUI Desktop](https://www.comfy.org/download) for generating pictures (only needed for images; Chat, Roleplay
  and Code work without it, and the setup can install it too)
- A GPU with at least 8 GB of VRAM for chat models, or 12 to 16 GB or more for picture generation and LoRA training

Also recommended (run in PowerShell):

```powershell
pip install nudenet pillow
```

NudeNet handles fast local image checks, and Pillow generates gallery thumbnails.

### Image models

Lumi doesn't come with any image models. The easiest way to get one is **Settings**, **Models**, **Open model guide**.
It downloads a first image model, explains how to pick others, and has buttons that open the right folders.

Lumi works with SDXL, Illustrious, Pony, NoobAI, SD 1.5, SD 3.5 Medium, Lumina 2, FLUX.1, Chroma, Z-Image and Qwen
Image. [Models and trainers](docs/models.md) lists the files each one needs and where they go.

## Install

1. Download `Lumi.zip` from the [latest release](https://github.com/emily7305/lumi/releases/latest).
2. Right-click it, choose **Extract All**, and unzip it to a folder you'll keep, such as `Documents\Lumi`.
3. Double-click `Lumi.exe` in that folder.

The first time you open it, Windows may show a "Windows protected your PC" warning. Click **More info**, then **Run
anyway**. If you'd rather not bypass that prompt, you can build the executable yourself (see [Building](#building)).

If nothing opens, run `Lumi (with console).bat` to see what Lumi is doing and check for errors.

### First start

A short setup runs the first time you open Lumi:

1. Enter your name.
2. Get a chat model. If Ollama isn't installed, press **Install Ollama**. Then download one of the suggested models. Lumi
   marks the one that suits your PC.
3. If you want pictures, press **Install ComfyUI**. It opens Comfy Desktop, where you press Install once more, and then
   Lumi can download a first image model.
4. Optional: open the model guide to find more models, or to import ones you already have.
5. Take a quick look at where everything lives.

The install buttons use winget, Windows' own installer. If your PC doesn't have it, the setup links to the download pages.

![The setup, on the chat model step](screenshots/setup.png)

You can rerun this anytime from **Settings**, **Run the setup again**.

### More models

**Settings**, **Models** opens the model guide:

- **Chat:** search Hugging Face, choose a size (Lumi says which ones run well on your PC) and download it. You can
  stop a download and continue it later. Your search words go to huggingface.co. The search leaves out models marked as
  adult or uncensored, and models that need a Hugging Face account.
- **Image:** two starter models, steps for finding others, and which file goes in which folder.
- **Import:** open the chat model folder (`data\chat_models`), drag your `.gguf` files in, and press **Add to
  Lumi**. Ollama makes its own copy, so you can delete the file afterwards. Image models and LoRAs go straight into
  ComfyUI's folders, which open from here too.

Lumi starts Ollama and ComfyUI automatically when it opens and stops them when it quits.

### Updating

Your chats, characters, pictures, settings and training aren't part of the download, so an update doesn't replace them.

1. Quit Lumi.
2. Copy your whole Lumi folder somewhere safe, in case you want to go back.
3. Download the new `Lumi.zip` from the [latest release](https://github.com/emily7305/lumi/releases/latest) and unzip it.
4. Open the unzipped folder, select everything in it and copy it into your Lumi folder. Choose **Replace the files in
   the destination** when Windows asks.
5. Start Lumi.

If you changed `web/character-choices.js`, copy your version back in after updating.

### Quitting

Click **Quit Lumi** at the bottom of the sidebar, or press `Esc` when nothing else is open. Closing the window also
quits Lumi, unless a LoRA is still training.

## Tabs

### Chat

![The Chat tab](screenshots/chat.png)

Chat with any model you've downloaded in Ollama.

- Pick your model and mode (General, Coding, Creative, or Custom) at the top.
- Stop, regenerate, edit, or copy any reply.
- Attach, paste, or drag in a picture from File Explorer to ask about it (requires a vision-capable model).
- Use `/img` followed by a description to generate a picture inline, like `/img a cat on a windowsill`.
- Conversations are saved in the sidebar, where you can search them or export them as text files. When a chat gets
  too long for the model, Lumi summarizes earlier messages automatically.

### Roleplay

![A roleplay chat](screenshots/roleplay.png)

Chat with characters in a story.

- Lumi is always available as a character to talk to.
- Click **New** next to Characters to create your own. There are four short steps: appearance, personality, opening
  scene, and portrait. Only the name is required, and **Write with AI** can write the longer parts for you.
- Pick looks, manner and traits from lists, sliders and buttons, or type your own. **Fill in the rest with AI** writes
  the longer parts for you. To change the choices, edit `web/character-choices.js`.
- Generate portraits with ComfyUI, upload your own, or drag an image onto a character.
- Click **Picture** at the top of a roleplay chat to illustrate the current moment in the story.
- Put a wide picture behind the chat with **Use as chat background**, then set how clearly it shows under **⋯** >
  **Chat background**.
- Check or edit what the character remembers in the **Memory** panel, and click **Pin** under any message you never
  want forgotten.

### Images

![The Images tab with a finished picture](screenshots/images.png)

Generate and edit pictures with ComfyUI.

- Type a description and click **Generate**, or use **Enhance prompt** to expand a short idea into a fuller
  description.
- Pick your image model and LoRAs under **Model**, set dimensions under **Picture**, and save or load settings with
  **Presets** next to the prompt.
- Use **Edit image** to modify an existing picture (you can also drag pictures straight from File Explorer).
- Generated pictures go to the **Gallery**, where you can open them, reuse their settings, or send them to Chat.
- To use a custom ComfyUI workflow, save it in ComfyUI via **Workflow**, **Export (API)** and import the file here.

### Code

![The Code tab after an edit](screenshots/code.png)

A coding helper that works on a folder you pick.

1. Click **Open folder** and choose your project.
2. Ask for what you need, for example "add a dark mode button" or "why does this crash".
3. Lumi reads and edits files in the folders you opened, and runs commands there. A command that reaches outside them
   always asks you first.

By default, it asks before every edit or command (you can change this under **Session settings**). Risky commands like
deleting files or pushing code always wait for your confirmation. Every edit shows up in the **Changes** panel and can
be undone with **Revert**.

Type `/` to see built-in commands like `/review` and `/explain`.

### LoRA training

![The LoRA tab with 15 training pictures](screenshots/lora.png)

Train an image model on a character, style, object, outfit, hairstyle, pose, expression, body part, place, camera look or lighting look in five steps:

1. Choose the subject and a model type (Illustrious / SDXL, Pony, NoobAI, SD 1.5, SD 3.5 Medium, FLUX.1,
   Chroma, Z-Image or Qwen Image). Lumina 2 can make pictures but not train LoRAs.
2. Add 15 to 40 training pictures. Lumi marks the ones that look nearly the same and suggests which to set aside.
3. Review the captions. A chat model writes them for you, and you can edit any of them.
4. Pick **Light**, **Balanced**, or **Strong** (Lumi estimates how long it will take).
5. Train, then pick the checkpoint you like best. It gets added to ComfyUI and shows up on the Images tab.

The trainers aren't bundled with Lumi. You install the one you need once: OneTrainer for most models, or ai-toolkit for
Qwen Image. [Models and trainers](docs/models.md#lora-trainers) has the steps.

### Settings

- **You:** Your name, avatar, and a few lines about yourself that roleplay characters can read.
- **Chat:** Creativity, chat memory size, and the model used for writing prompts.
- **Chat modes:** The system instructions behind General, Coding, Creative, and Custom.
- **Where pictures are saved:** The folder your generated pictures go to.
- **Models:** Open the model guide, or the folders your models go in.
- **Setup:** Run the first-start setup again.

## Use Lumi from your phone

Your phone can open the Lumi that runs on your PC. Every tab works, and the PC does the work. It's off until you turn
it on.

**At home**

1. On the PC, open **Settings**, find **Your phone** and press **Turn on phone access**.
2. If Windows asks about the network, allow private networks only.
3. With the phone on the same Wi-Fi, point its camera at the QR code and open the link.

The code works once, for five minutes. After that the phone stays paired until you remove it on the same card. What
passes over your Wi-Fi isn't encrypted, so only do this on a network you trust.

**Away from home**

This uses [Tailscale](https://tailscale.com/download), a free app from another company that joins your own devices in a
private, encrypted network. It needs an account with them. Install it on the PC and the phone, sign in to both, then
pick **Away from home** on the card and follow the steps. Don't open a port on your router.

**Good to know**

- The Code tab is off for phones. The agent can change files and run commands, so turn it on only if nobody else picks
  up your phone.
- The PC has to be on and awake. The card has a switch that keeps it awake.
- Replies and pictures finish on the PC even if the phone loses its connection. The coding agent pauses if the phone
  that started it goes to sleep, so start long jobs on the PC.
- If you change the same chat on both devices at once, Lumi keeps both versions.

<img src="screenshots/phone.png" alt="Lumi on a phone: a chat, and the gallery" width="560">

## Troubleshooting

If replies feel slow or you hit out-of-memory errors, your GPU probably can't hold a large chat model and an image
model at the same time. Lumi swaps between them automatically, so expect a brief pause when switching from chatting to
making pictures. Lowering **Chat memory size** in Settings can also help.

## Your files

Lumi keeps everything (chats, characters, pictures and settings) inside its own folder. Generated pictures go to
`outputs` unless you pick another folder in Settings. To back up Lumi or move it to another PC, just copy the whole
folder.

Most things you delete go to the Windows Recycle Bin.

## Building

The source for `Lumi.exe` and the app window lives in the `launcher` folder. To build them yourself, double-click
`launcher\build.bat`. It uses the C# compiler already included with Windows.

To run Lumi in your normal browser without the executable, open PowerShell in the Lumi folder and run:

```powershell
python server.py
```

Then open <http://127.0.0.1:8765>.

## License

MIT License, see `LICENSE`. You can use, modify, and share Lumi as long as that file stays with every copy. There is no
warranty.

Included parts with their own licenses:

- Fonts in `web\fonts` (Fredoka and Atkinson Hyperlegible Next): SIL Open Font License 1.1 (license files are next to
  the fonts)
- Microsoft WebView2 files in `app`: `app\WebView2-LICENSE.txt`
