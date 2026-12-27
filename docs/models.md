# Models and trainers

Which files each image model needs, where they go, and how to set up LoRA training. If you're new to this, start with
**Settings**, **Models**, **Open model guide** in Lumi instead. It does most of it for you.

- [Image models](#image-models)
- [LoRA trainers](#lora-trainers)

## Image models

Lumi uses whatever you've put in ComfyUI's `models` folder, which lives inside the folder you chose when installing
ComfyUI Desktop (`Documents\ComfyUI` unless you changed it).

Drop each file into the right place:

- **SDXL, Illustrious, Pony, NoobAI, SD 1.5, SD 3.5 Medium and Lumina 2 / Neta Lumina models** go in
  `models\checkpoints`. Each one is a single `.safetensors` file. An SD 3.5 file without its own text encoders also
  needs `clip_g`, `clip_l` and a `t5xxl` file in `models\text_encoders`. Lumi adds the instruction Lumina 2 expects
  at the start of your prompt.
  Pony and NoobAI have their own workflows on the Images tab, which add each model's quality tags to your prompt. NoobAI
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

## LoRA trainers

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

[Back to the README](../README.md)
