"""MNIST with fleetlog: metrics every 50 steps, a sample image per epoch, the model as an artifact.
The data comes in encrypted (fleet job pack --secret) and is decrypted into $FLEET_SECRET_DIR, a tmpfs."""
import gzip
import os
import struct
import zlib

import fleetlog
import numpy as np
import torch
import torch.distributed as dist
import torch.nn as nn
import torch.nn.functional as F


def idx(path):
    with gzip.open(path) as f:
        data = f.read()
    dims = data[3]
    shape = [int.from_bytes(data[4 + 4 * i:8 + 4 * i], "big") for i in range(dims)]
    return np.frombuffer(data, np.uint8, offset=4 + 4 * dims).reshape(shape)


def png(gray):  # a grayscale uint8 array as PNG bytes, without PIL
    h, w = gray.shape
    raw = b"".join(b"\x00" + gray[y].tobytes() for y in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def main():
    ddp = int(os.environ.get("WORLD_SIZE", "1")) > 1
    rank, local = int(os.environ.get("RANK", "0")), int(os.environ.get("LOCAL_RANK", "0"))
    if ddp:
        dist.init_process_group("nccl")
    torch.cuda.set_device(local)
    dev = torch.device("cuda", local)
    lr = float(fleetlog.config.get("lr", 1e-3))
    epochs = int(fleetlog.config.get("epochs", 3))
    if rank == 0:
        fleetlog.init(config={"lr": lr, "epochs": epochs, "world": dist.get_world_size() if ddp else 1, "gpu": torch.cuda.get_device_name(dev)})
    D = os.environ.get("FLEET_SECRET_DIR", "/work/secret")
    xtr = torch.tensor(idx(f"{D}/train-images-idx3-ubyte.gz"), dtype=torch.float32).div(255).unsqueeze(1)
    ytr = torch.tensor(idx(f"{D}/train-labels-idx1-ubyte.gz"), dtype=torch.long)
    xte = torch.tensor(idx(f"{D}/t10k-images-idx3-ubyte.gz"), dtype=torch.float32).div(255).unsqueeze(1).to(dev)
    yte = torch.tensor(idx(f"{D}/t10k-labels-idx1-ubyte.gz"), dtype=torch.long).to(dev)
    world = dist.get_world_size() if ddp else 1
    xtr, ytr = xtr[rank::world].to(dev), ytr[rank::world].to(dev)
    model = nn.Sequential(nn.Conv2d(1, 32, 3), nn.ReLU(), nn.Conv2d(32, 64, 3), nn.ReLU(), nn.MaxPool2d(2),
                          nn.Flatten(), nn.Linear(9216, 128), nn.ReLU(), nn.Linear(128, 10)).to(dev)
    net = nn.parallel.DistributedDataParallel(model, device_ids=[local]) if ddp else model
    opt = torch.optim.AdamW(net.parameters(), lr)
    steps_per_epoch = len(xtr) // 128
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, lr, total_steps=epochs * steps_per_epoch)
    step = 0
    for epoch in range(epochs):
        perm = torch.randperm(len(xtr), device=dev)
        for i in range(0, len(xtr) - 127, 128):
            b = perm[i:i + 128]
            loss = F.cross_entropy(net(xtr[b]), ytr[b])
            opt.zero_grad()
            loss.backward()
            opt.step()
            sched.step()
            step += 1
            if rank == 0 and step % 50 == 0:
                fleetlog.log({"train/loss": loss.item(), "train/lr": sched.get_last_lr()[0]}, step=step)
        with torch.no_grad():
            pred = model(xte).argmax(1)
            acc = (pred == yte).float().mean().item()
        if rank == 0:
            fleetlog.log({"test/acc": acc, "epoch": epoch + 1}, step=step)
            print(f"epoch {epoch + 1}: test accuracy {acc:.4f}", flush=True)
            # 8 test digits side by side, scaled up 4x.
            row = (xte[:8, 0].cpu().numpy() * 255).astype(np.uint8)
            img = np.kron(np.concatenate(list(row), axis=1), np.ones((4, 4), np.uint8))
            fleetlog.image("test digits", png(img), step=step, caption="predicted " + " ".join(map(str, pred[:8].tolist())))
    if rank == 0:
        os.makedirs("/work/out", exist_ok=True)
        torch.save(model.state_dict(), "/work/out/model.pt")
        fleetlog.artifact("model", "/work/out/model.pt", delete=True)
        fleetlog.summary({"test_acc": acc, "steps": step})
        fleetlog.finish()
    if ddp:
        dist.destroy_process_group()


if __name__ == "__main__":
    main()
