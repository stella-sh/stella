import sys, io, struct
import numpy as np
from PIL import Image
subs = int(sys.argv[1])
inp, out = sys.stdin.buffer, sys.stdout.buffer
def read(n):
    b = inp.read(n)
    return b if b and len(b) == n else None
while True:
    acc = None
    for k in range(subs):
        h = read(4)
        if h is None:
            sys.exit(0)
        data = read(struct.unpack('>I', h)[0])
        a = np.asarray(Image.open(io.BytesIO(data)).convert('RGB'), dtype=np.float32)
        a = (a / 255.0) ** 2.2
        acc = a if acc is None else acc + a
    f = np.clip(((acc / subs) ** (1 / 2.2)) * 255.0 + 0.5, 0, 255).astype(np.uint8)
    out.write(f.tobytes())