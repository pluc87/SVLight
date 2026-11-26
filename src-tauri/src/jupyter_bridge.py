import json
import os
import queue
import sys
import threading


def send(value):
    print(json.dumps(value, ensure_ascii=True), flush=True)


try:
    from jupyter_client import KernelManager
except ImportError:
    send({"error": "Installe jupyter_client et ipykernel dans le Python configuré pour SVLight."})
    sys.exit(1)


commands = queue.Queue(maxsize=8)


def read_commands():
    try:
        for line in sys.stdin:
            commands.put(json.loads(line))
    finally:
        commands.put(None)


def output(kind, content):
    if kind == "clear_output":
        return {"clear": True}
    if kind == "stream":
        return {"output_type": kind, "name": content.get("name", "stdout"), "text": content.get("text", "")[:48000]}
    if kind == "error":
        return {
            "output_type": kind,
            "ename": content.get("ename", "")[:256],
            "evalue": content.get("evalue", "")[:4000],
            "traceback": str("\n".join(content.get("traceback", [])))[:42000].splitlines(),
        }
    if kind not in ("execute_result", "display_data", "update_display_data"):
        return None
    incoming = content.get("data", {})
    data = {"text/plain": str(incoming.get("text/plain", ""))[:48000]}
    for mime in ("image/png", "image/jpeg", "image/gif", "image/webp"):
        value = incoming.get(mime)
        if isinstance(value, str) and len(value) <= 650000:
            data[mime] = value
            break
    return {"output_type": kind, "data": data}


def main():
    adapter = None
    client = None
    turn = None
    threading.Thread(target=read_commands, daemon=True).start()
    try:
        while True:
            try:
                command = commands.get(timeout=0.05) if turn else commands.get()
            except queue.Empty:
                command = {}
            if command is None:
                break
            method = command.get("method")
            if method == "interrupt" and adapter and turn:
                try:
                    adapter.interrupt_kernel()
                except Exception as error:
                    send({"type": "warning", "error": str(error)[:4000]})
            elif method == "run":
                ticket = command["id"]
                if turn:
                    send({"type": "done", "id": ticket, "error": "Une cellule est déjà en cours."})
                else:
                    if not adapter:
                        try:
                            adapter = KernelManager(kernel_name=sys.argv[1])
                            if sys.argv[2] == "project":
                                adapter.kernel_spec.argv = [
                                    sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}",
                                ]
                            adapter.start_kernel(cwd=os.getcwd())
                            client = adapter.client()
                            client.start_channels()
                            client.wait_for_ready(timeout=25)
                        except Exception as error:
                            send({"type": "done", "id": ticket, "error": str(error)[:4000]})
                            break
                    parent = client.execute(command["code"], allow_stdin=False)
                    turn = {"id": ticket, "parent": parent, "outputs": 0, "bytes": 0}
            if not turn:
                continue
            try:
                message = client.get_iopub_msg(timeout=0.15)
            except queue.Empty:
                if not adapter.is_alive():
                    send({"type": "done", "id": turn["id"], "error": "Le noyau Jupyter s’est arrêté."})
                    break
                continue
            if message.get("parent_header", {}).get("msg_id") != turn["parent"]:
                continue
            content = message["content"]
            if message["msg_type"] == "status" and content.get("execution_state") == "idle":
                while True:
                    try:
                        reply = client.get_shell_msg(timeout=5)
                    except queue.Empty:
                        reply = {}
                        break
                    if reply.get("parent_header", {}).get("msg_id") == turn["parent"]:
                        break
                send({"type": "done", "id": turn["id"], "execution": reply.get("content", {}).get("execution_count")})
                turn = None
                continue
            value = output(message["msg_type"], content)
            if value is not None:
                turn["outputs"] += 1
                turn["bytes"] += len(json.dumps(value, ensure_ascii=True))
                if turn["outputs"] <= 100 and turn["bytes"] <= 2_000_000:
                    send({"type": "output", "id": turn["id"], "output": value})
    finally:
        if client:
            client.stop_channels()
        if adapter:
            try:
                adapter.shutdown_kernel(now=True)
            except Exception:
                pass


main()
