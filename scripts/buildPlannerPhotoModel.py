"""Rebuild the planner's TinyCLIP vision graph and fixed text projections.

Run with the pinned ONNX export and tokenizer.json in a source directory:
python scripts/buildPlannerPhotoModel.py <source-directory>
Requires onnx, onnxruntime, numpy and tokenizers. The production build uses the
checked-in model. Changing prompts requires regenerating the graph.
"""
import hashlib
import json
import sys
import tempfile
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from onnx import TensorProto, helper, numpy_helper
from tokenizers import Tokenizer

root = Path(__file__).resolve().parents[1]
source = Path(sys.argv[1])
model = source / "model_quantized.onnx"
if hashlib.sha256(model.read_bytes()).hexdigest() != "10921310ddef06557ec1598d1260470a0a4db53f70ffe0deb60b946dcad6d27a":
    raise ValueError("Unexpected TinyCLIP source graph")
subjects = json.loads((root / "src/lib/plannerPhotoSubjects.json").read_text(encoding="utf8"))
tokenizer = Tokenizer.from_file(str(source / "tokenizer.json"))
tokenizer.enable_padding(pad_id=49407, pad_token="<|endoftext|>")
tokens = tokenizer.encode_batch(["a photo of " + row["prompt"] for row in subjects])
session = ort.InferenceSession(str(model), providers=["CPUExecutionProvider"])
embeddings, = session.run(["text_embeds"], {
    "input_ids": np.array([row.ids for row in tokens], dtype="int64"),
    "attention_mask": np.array([row.attention_mask for row in tokens], dtype="int64"),
    "pixel_values": np.zeros((1, 3, 224, 224), dtype="float32"),
})
with tempfile.TemporaryDirectory() as temp:
    vision = Path(temp) / "vision.onnx"
    onnx.utils.extract_model(str(model), str(vision), ["pixel_values"], ["image_embeds"])
    graph = onnx.load(vision)
graph.graph.initializer.append(numpy_helper.from_array(embeddings.T.copy(), "subject_vectors"))
graph.graph.node.append(helper.make_node("MatMul", ["image_embeds", "subject_vectors"], ["subject_scores"]))
graph.graph.output.append(helper.make_tensor_value_info("subject_scores", TensorProto.FLOAT, [1, len(subjects)]))
onnx.checker.check_model(graph)
out = root / "public/planner-vision"
out.mkdir(exist_ok=True)
onnx.save(graph, out / "job-photos-v1.onnx")
