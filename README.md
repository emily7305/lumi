# Lumi

A local AI app for Windows. Chat with AI models, roleplay with characters, generate and edit pictures, let a coding
helper work on your files, and train your own image styles (LoRAs). Everything runs on your own PC. No accounts, and
nothing is sent online.

Lumi won't write or draw anything sexual, gory, hateful, or dangerous, and that filter can't be turned off.

## Disclaimer

Lumi runs models that you choose and download yourself. Models can get things wrong, and the Code tab can edit files
and run commands on your PC. You're responsible for how you use Lumi, including what the models generate, any changes
made to your files, and anything you share. Lumi is provided as-is, with no warranty. See [License](#license).

## Requirements

- Windows 10 or 11
- [Python](https://www.python.org/downloads/) 3.11 or newer (tick **Add python.exe to PATH** in the installer)
- [Ollama](https://ollama.com/download) for running chat models
- [ComfyUI Desktop](https://www.comfy.org/download) for generating pictures (only needed for images; Chat, Roleplay
  and Code work without it)
- A GPU with at least 8 GB of VRAM for chat models, or 12 to 16 GB or more for picture generation and LoRA training

Also recommended (run in PowerShell):

```powershell
pip install nudenet pillow
```

NudeNet handles fast local image checks, and Pillow generates gallery thumbnails.

### Image models

Lumi doesn't come with any image models. It uses whatever you've put in ComfyUI's `models` folder, which lives inside
the folder you chose when installing ComfyUI Desktop (`Documents\ComfyUI` unless you changed it).

Drop each file into the right place:

- **SDXL, Illustrious, Pony, NoobAI, SD 1.5, SD 3.5 Medium and Lumina 2 / Neta Lumina models** go in
  `models\checkpoints`. Each one is a single `.safetensors` file. An SD 3.5 file without its own text encoders also
  needs `clip_g`, `clip_l` and a `t5xxl` file in `models\text_encoders`. Lumi adds the instruction Lumina 2 expects
  at the start of your prompt.
  Pony and NoobAI have their own recipes on the Images tab, which add each model's quality tags to your prompt. NoobAI
  comes in a standard and a v-prediction version: Lumi reads which one from the file, or you can set it under
  Fine-tune.
- **LoRAs** go in `models\loras`.
- **Qwen Image** needs three files: the model in `models\diffusion_models`, the text encoder in
  `models\text_encoders`, and the VAE in `models\vae`.
- **FLUX.1 dev, FLUX.1 schnell and FLUX.1 Kontext** each need the model in `models\diffusion_models`, plus two text
  encoders in `models\text_encoders` (`clip_l` and a `t5xxl` file) and the FLUX VAE (`ae.safetensors`) in `models\vae`.
  The three share the text encoders and VAE. Kontext changes a picture you give it, so it also shows up under **Edit**.
- **Chroma** needs the model in `models\diffusion_models`, a `t5xxl` text encoder and the FLUX VAE.
- **Z-Image and Z-Image Turbo** each need the model in `models\diffusion_models`, the `qwen_3_4b` text encoder and
  the FLUX VAE (`ae.safetensors`).

Restart ComfyUI once you've added them, and they'll show up in the Images tab. Any LoRA you train in Lumi lands in
`loras` on its own.

## Install

1. Click **Code**, then **Download ZIP** at the top of this page.
2. Unzip it to a folder you'll keep, such as `Documents\Lumi`.
3. Double-click `Lumi.exe` in that folder.

The first time you open it, Windows may show a "Windows protected your PC" warning. Click **More info**, then **Run
anyway**. If you'd rather not bypass that prompt, you can build the executable yourself (see [Building](#building)).

If nothing opens, run `Lumi (with console).bat` to see what Lumi is doing and check for errors.

### First start

A short setup runs the first time you open Lumi:

1. Enter your name.
2. Pick a chat model. Lumi checks Ollama and lists a few options you can download, or you can pull one yourself in
   PowerShell:
   ```powershell
   ollama pull gemma3:4b
   ```
3. Wait for Lumi to verify that ComfyUI is running and has an image model.
4. Take a quick look at where everything lives.

![The setup, on the chat model step](screenshots/setup.png)

You can rerun this anytime from **Settings**, **Run the setup again**.

Lumi starts Ollama and ComfyUI automatically when it opens and stops them when it quits.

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
  scene, and portrait. Only the name is required, and **Draft it for me** can write the longer parts for you.
- Generate portraits with ComfyUI, upload your own, or drag an image onto a character.
- Click **Picture** at the top of a roleplay chat to illustrate the current moment in the story.
- Check or edit what the character remembers in the **Memory** panel, and click **Pin** under any message you never
  want forgotten.

### Images

![The Images tab with a finished picture](screenshots/images.png)

Generate and edit pictures with ComfyUI.

- Type a description and click **Generate**, or use **Enhance prompt** to expand a short idea into a fuller
  description.
- Pick your image model and LoRAs under **Look**, set dimensions under **Picture**, and save or load settings with
  **Presets** next to the prompt.
- Use **Edit image** to modify an existing picture (you can also drag pictures straight from File Explorer).
- Generated pictures go to the **Gallery**, where you can open them, reuse their settings, or send them to Chat.
- To use a custom ComfyUI workflow, save it in ComfyUI via **Workflow**, **Export (API)** and import the file here.

### Code

![The Code tab after an edit](screenshots/code.png)

A coding helper that works on a folder you pick.

1. Click **Open folder** and choose your project.
2. Ask for what you need, for example "add a dark mode button" or "why does this crash".
3. Lumi reads and edits files and runs commands, staying strictly inside the folders you opened.

By default, it asks before every edit or command (you can change this under **Session settings**). Risky commands like
deleting files or pushing code always wait for your confirmation. Every edit shows up in the **Changes** panel and can
be undone with **Revert**.

Type `/` to see built-in commands like `/review` and `/explain`.

### LoRA training

![The LoRA tab with 15 training pictures](screenshots/lora.png)

Train an image model on a character, style, object, outfit, hairstyle, pose, expression, body part, place, camera look or lighting look in five steps:

1. Choose what to teach and pick a model type (Illustrious / SDXL, Pony, NoobAI, SD 1.5, SD 3.5 Medium, FLUX.1,
   Chroma, Z-Image or Qwen Image). Lumina 2 can make pictures but not train LoRAs.
2. Add 15 to 40 training pictures.
3. Review the captions. A chat model writes them for you, and you can edit any of them.
4. Pick **Light**, **Balanced**, or **Strong** (Lumi estimates how long it will take).
5. Train, then pick the checkpoint you like best. It gets added to ComfyUI and shows up on the Images tab.

The trainers aren't bundled with Lumi. Install the one you need once:

- **SDXL:** Download [OneTrainer](https://github.com/Nerogar/OneTrainer) into `tools\OneTrainer` inside the Lumi folder
  and run its `install.bat`. Train once in OneTrainer itself with an SDXL model so Lumi has baseline settings to work
  from. Pony, NoobAI, SD 1.5, SD 3.5 Medium, FLUX.1, Chroma and Z-Image use the same install and start from
  OneTrainer's own LoRA presets instead.
- **FLUX.1, Chroma and Z-Image:** These train on the model file you already have in ComfyUI. The first run also
  downloads that model's text encoders and VAE from Hugging Face (about 8 to 10 GB), and Lumi asks before it starts.
  Z-Image trains on the base Z-Image file, and the LoRAs also load into Turbo. FLUX.1 trains on the
  dev file only, and the LoRAs also work with schnell. For FLUX.1 dev, log in to Hugging Face, accept the licence on
  the FLUX.1-dev page, and paste your Hugging Face token into the **Hugging Face Token** box on OneTrainer's model tab
  once (OneTrainer keeps it in its `secrets.json`, and Lumi's runs use it too). ComfyUI's "scaled fp8" model files
  can't be used for training: Lumi says so in step 1. Kontext can't be trained, but downloaded Kontext LoRAs work.
- **SD 3.5 Medium:** The usual `sd3.5_medium.safetensors` has no text encoders of its own, so the trainer downloads the
  official SD 3.5 Medium model from Hugging Face once (about 16 GB) and trains on that. The LoRAs work with your ComfyUI
  file. A file with full-size text encoders built in is trained on directly. Files with reduced-size ones can't be used.
  Accept the licences on the stable-diffusion-3.5-medium and stable-diffusion-3-medium-diffusers pages first, and add
  your token to OneTrainer as above.
- **Qwen Image:** Download [ai-toolkit](https://github.com/ostris/ai-toolkit) into `tools\ai-toolkit` inside the Lumi
  folder and follow its Windows install steps.

If training fails right away with a missing-file error, your antivirus may have quarantined something. Add the `tools`
folder to your antivirus exclusions and reinstall the trainer.

### Settings

- **You:** Your name, avatar, and a few lines about yourself that roleplay characters can read.
- **Chatting:** Creativity, chat memory size, and the model used for writing prompts.
- **Chat modes:** The system instructions behind General, Coding, Creative, and Custom.
- **Where pictures are saved:** The folder your generated pictures go to.
- **Setup:** Run the first-start setup again.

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
