# Planner photo model

The browser downloads the bundled model on first use. A same-origin worker decodes project thumbnails, center-crops to 224 pixels, normalizes RGB channels with the CLIP processor values and compares the resulting image embedding with construction subjects. The highest-supported subject supplies a reviewed caption starter. Unclear matches and near-duplicate views are omitted. All inference runs on the device.

One worker serves an entire project review. IndexedDB on the reviewing device caches the scores and embeddings under the model version and the immutable photo revision ID. A fresh Procore inventory determines which IDs are eligible on every new review. Bump the score database version in the worker when changing the model, prompt vectors or preprocessing.

The 9 MB graph contains the quantized TinyCLIP vision encoder and precomputed normalized text vectors for the ordered prompts in `src/lib/plannerPhotoSubjects.json`. Caption or topic wording can be edited independently. Changing the prompts or their order requires rebuilding the graph. The source export and the upstream model carry the MIT license. [Pinned ONNX export](https://huggingface.co/onnx-community/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M-ONNX/tree/9463a9c508a344c837ffefe9d724f3827bf2dc79) · [TinyCLIP](https://github.com/wkcn/TinyCLIP)

To rebuild, download `onnx/model_quantized.onnx` and `tokenizer.json` from the pinned revision into a temporary directory, using the filename `model_quantized.onnx` there. Install the Python packages named in the script and run `python scripts/buildPlannerPhotoModel.py <source-directory>`. The script verifies the source graph digest. Release builds use the checked-in result.

`scripts/preparePlannerPhotoRuntime.mjs` copies the pinned ONNX Runtime Web distribution from npm to the same-origin static asset directory during predev and prebuild. Launchers that start Next directly should run that script after installing dependencies. Runtime and model licenses are served under `/planner-vision/`.
