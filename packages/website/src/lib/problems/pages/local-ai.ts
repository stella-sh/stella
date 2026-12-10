import { shortGuide } from "../short";
import type { ProblemPage } from "../types";

export const LOCAL_AI_PAGES: ProblemPage[] = [
  shortGuide({
    slug: "add-models-and-loras-to-comfyui",
    niche: "local-ai",
    searchPhrases: [
      "where to put loras in comfyui",
      "comfyui lora folder",
      "comfyui install models",
      "how to add models to comfyui from civitai",
      "comfyui missing models",
    ],
    title: "Where to put LoRAs and models in ComfyUI",
    description:
      "Downloaded a model or LoRA from Civitai or Hugging Face? Stella (stella.sh) puts each file in the right ComfyUI folder so it shows up in your nodes.",
    h1: "Where to put LoRAs and models in ComfyUI",
    short: "Add models and LoRAs",
    lede: "Every download in the right folder and showing up in the list.",
    answer:
      "Each kind of file has its own folder inside ComfyUI's models folder: checkpoints, loras, vae and more. Stella (stella.sh) downloads from Civitai or Hugging Face, sorts each file into place and can share folders with Forge.",
    gets: [
      "Models, LoRAs and VAEs sorted into place",
      "Downloads straight from Civitai or Hugging Face links",
      "One models folder shared with Forge or A1111",
    ],
    prompt:
      "I have a pile of .safetensors files from Civitai in Downloads. Put them where ComfyUI can see them.",
    demo: {
      ack: "On it. Working out what each file is.",
      task: "Sorting models into ComfyUI",
      rows: ["Reading 9 files in Downloads", "Telling checkpoints from LoRAs", "Moving them into ComfyUI/models"],
      reply:
        "Done. 2 checkpoints went to models/checkpoints, 6 LoRAs to models/loras and 1 VAE to models/vae. Press R in ComfyUI and they're in the lists.",
    },
    faq: [
      ["Why doesn't my LoRA show up in ComfyUI?", "It's in the wrong folder, or ComfyUI hasn't refreshed. LoRAs go in models/loras; press R or restart."],
      ["Can ComfyUI use my A1111 or Forge models?", "Yes. One small settings file points ComfyUI at the other app's model folders, so nothing is copied twice."],
    ],
    byHand: [
      "Full models go in models/checkpoints, LoRAs in models/loras, VAEs in models/vae, upscalers in models/upscale_models.",
      "Flux and other newer models split up: the main file in models/diffusion_models, text encoders in models/text_encoders.",
      "To share folders, rename extra_model_paths.yaml.example in the ComfyUI folder and set base_path to your A1111 or Forge folder.",
    ],
    related: ["pc-cleanup/find-large-files-taking-up-space", "local-ai/make-comfyui-faster-low-vram", "local-ai/torch-not-compiled-with-cuda-enabled"],
    platforms: ["windows", "mac", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "torch-not-compiled-with-cuda-enabled",
    niche: "local-ai",
    searchPhrases: [
      "torch not compiled with cuda enabled",
      "assertionerror torch not compiled with cuda enabled comfyui",
      "torch not compiled with cuda enabled windows",
      "comfyui torch cuda version mismatch",
      "cuda error no kernel image is available",
    ],
    title: "Torch not compiled with CUDA enabled: fix it",
    description:
      "Getting AssertionError: Torch not compiled with CUDA enabled? Stella (stella.sh) puts the right PyTorch for your NVIDIA card in the Python your app uses.",
    h1: "Torch not compiled with CUDA enabled: get your graphics card working",
    short: "Torch not compiled with CUDA",
    lede: "Your app using the graphics card again instead of crawling.",
    answer:
      "The error means the app has a copy of PyTorch built without NVIDIA support, so it can't use your card. Stella (stella.sh) swaps in the CUDA build that matches your card and driver, in the Python that app runs.",
    gets: [
      "The right PyTorch for your card and driver",
      "Installed in the app's own Python, not another one",
    ],
    prompt:
      "ComfyUI says AssertionError: Torch not compiled with CUDA enabled. I have an RTX 3060. Fix it.",
    demo: {
      ack: "On it. Finding which Python ComfyUI really uses.",
      task: "Fixing Torch and CUDA",
      rows: ["ComfyUI has the processor-only PyTorch", "Installing PyTorch with CUDA for your driver", "Starting ComfyUI on the RTX 3060"],
      reply:
        "Fixed. ComfyUI had a PyTorch with no CUDA, pulled in by a node pack. It now has the CUDA build and starts on your RTX 3060.",
    },
    faq: [
      ["Why does Torch not compiled with CUDA enabled keep coming back?", "A custom node or update reinstalls the plain PyTorch. Stella puts the CUDA one back and names the pack."],
      ["I have an AMD card or a Mac. What now?", "CUDA is NVIDIA only. The app needs the AMD or Apple version of PyTorch instead, and the setting asking for CUDA switched off."],
      ["What does no kernel image is available mean?", "Your PyTorch is too old for your card, common on RTX 50 series. A newer CUDA build fixes it."],
    ],
    byHand: [
      "Use the app's own Python: python_embeded in ComfyUI portable, venv in Forge.",
      "With that Python: pip uninstall torch torchvision torchaudio, then install the CUDA build from [pytorch.org](https://pytorch.org/get-started/locally/).",
    ],
    related: ["local-ai/make-comfyui-faster-low-vram", "local-ai/add-models-and-loras-to-comfyui", "pc-gaming/update-graphics-drivers"],
    platforms: ["windows", "linux"],
    lastChecked: "2026-11-24",
  }),
  shortGuide({
    slug: "make-comfyui-faster-low-vram",
    niche: "local-ai",
    searchPhrases: [
      "how to make comfyui faster",
      "comfyui low vram",
      "comfyui slow generation",
      "stable diffusion low vram",
      "comfyui slow after first generation",
    ],
    title: "Make ComfyUI faster on a low VRAM graphics card",
    description:
      "ComfyUI slow on a 6 or 8 GB card? Stella (stella.sh) picks lighter models, the right low VRAM settings and quicker samplers so your pictures come out faster.",
    h1: "How to make ComfyUI faster on a low VRAM card",
    short: "Speed up a small graphics card",
    lede: "Quicker pictures from the graphics card you already have.",
    answer:
      "On a small card, most slowness comes from a model too big to fit, so it keeps spilling into normal memory. Stella (stella.sh) swaps in lighter copies, fewer-step versions and the right ComfyUI settings for your card.",
    gets: [
      "Models sized to fit your card's memory",
      "Fast few-step versions where they exist",
      "Startup settings tuned for your card",
    ],
    prompt:
      "ComfyUI takes 3 minutes per SDXL picture on my GTX 1660 with 6 GB. Make it faster.",
    demo: {
      ack: "On it. Seeing where the time goes.",
      task: "Speeding up ComfyUI",
      rows: ["Model spills out of your 6 GB", "Adding a 4-step speed LoRA", "Turning on low VRAM mode", "Applying the fix GTX 16 cards need"],
      reply:
        "Done. The model now fits your card, the speed LoRA cuts 30 steps to 4, and the GTX 16 series fix is set. Pictures should take a fraction of the time.",
    },
    faq: [
      ["Why is ComfyUI slow after the first picture?", "Usually it reloads the model each time because your card is full. Low VRAM mode or a smaller model keeps it loaded."],
    ],
    byHand: [
      "In NVIDIA Control Panel, set CUDA Sysmem Fallback Policy to Prefer No Sysmem Fallback so it errors instead of crawling.",
      "Use SDXL Lightning, Hyper or DMD2 LoRAs for 4 to 8 steps with CFG around 1 to 2.",
      "Start with --lowvram on 4 to 6 GB cards.",
      "Use fp8 or GGUF copies of big models.",
    ],
    related: ["local-ai/add-models-and-loras-to-comfyui", "local-ai/torch-not-compiled-with-cuda-enabled", "pc-gaming/update-graphics-drivers"],
    platforms: ["windows", "linux"],
    lastChecked: "2026-11-24",
  }),
];
