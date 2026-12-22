# Example fleet job: a small MNIST CNN on one GPU or several (DDP with torchrun).
#   fleet job pack examples/mnist --secret <folder with the four MNIST .gz files> --name mnist
#   fleet job submit mnist --gpus 2 --vram 8 --ram 16 --config lr=1e-3
FROM python:3.12-slim
RUN pip install --no-cache-dir numpy torch --extra-index-url https://download.pytorch.org/whl/cu128
COPY train.py /app/train.py
CMD ["sh", "-c", "torchrun --standalone --nproc_per_node=${NGPU:-1} /app/train.py"]
