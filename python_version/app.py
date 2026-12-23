"""
app.py: a small window for rendering the soundscape without the command line.

    python3 app.py
"""
import os
import queue
import threading
import tkinter as tk
from tkinter import filedialog, ttk

import sound

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DIR = os.path.join(HERE, 'renders')


class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title('smooth-jazz')
        self.resizable(False, False)
        self.msgs = queue.Queue()
        self.busy = False

        self.seed = tk.StringVar(value=str(sound.SEED))
        self.minutes = tk.StringVar(value=f'{sound.SECONDS / 60:g}')
        self.out_dir = tk.StringVar(value=DEFAULT_DIR)
        self.name = tk.StringVar(value='')
        self.macros = {k: tk.DoubleVar(value=v['bias']) for k, v in sound.MACROS.items()}
        self.status = tk.StringVar(value='Ready.')

        f = ttk.Frame(self, padding=14)
        f.grid(sticky='nsew')
        row = 0

        ttk.Label(f, text='Seed').grid(row=row, column=0, sticky='w')
        ttk.Entry(f, textvariable=self.seed, width=12).grid(row=row, column=1, sticky='w')
        ttk.Button(f, text='Random', command=self.random_seed).grid(row=row, column=2, sticky='w')
        row += 1

        ttk.Label(f, text='Minutes').grid(row=row, column=0, sticky='w', pady=(6, 0))
        ttk.Entry(f, textvariable=self.minutes, width=12).grid(row=row, column=1, sticky='w', pady=(6, 0))
        row += 1

        hints = {'mood': 'serene … ominous', 'wet': 'dry … wet', 'pulse': 'slow … fast'}
        for k, var in self.macros.items():
            ttk.Label(f, text=k.capitalize()).grid(row=row, column=0, sticky='w', pady=(8, 0))
            val = ttk.Label(f, width=5)
            scale = ttk.Scale(f, from_=0, to=1, variable=var, length=220,
                              command=lambda v, lab=val: lab.config(text=f'{float(v):.2f}'))
            scale.grid(row=row, column=1, columnspan=2, sticky='we', pady=(8, 0))
            val.grid(row=row, column=3, sticky='w', pady=(8, 0))
            val.config(text=f'{var.get():.2f}')
            row += 1
            ttk.Label(f, text=hints.get(k, ''), foreground='gray').grid(row=row, column=1, columnspan=2, sticky='w')
            row += 1

        ttk.Label(f, text='Save to').grid(row=row, column=0, sticky='w', pady=(10, 0))
        ttk.Entry(f, textvariable=self.out_dir, width=30).grid(row=row, column=1, columnspan=2, sticky='we', pady=(10, 0))
        ttk.Button(f, text='Choose…', command=self.choose_dir).grid(row=row, column=3, sticky='w', pady=(10, 0))
        row += 1

        ttk.Label(f, text='File name').grid(row=row, column=0, sticky='w', pady=(6, 0))
        ttk.Entry(f, textvariable=self.name, width=30).grid(row=row, column=1, columnspan=2, sticky='we', pady=(6, 0))
        row += 1
        ttk.Label(f, text='blank = blebbing_<seed>.wav', foreground='gray').grid(row=row, column=1, columnspan=2, sticky='w')
        row += 1

        self.button = ttk.Button(f, text='Render', command=self.start)
        self.button.grid(row=row, column=0, columnspan=4, pady=(14, 6))
        row += 1
        ttk.Label(f, textvariable=self.status, wraplength=340).grid(row=row, column=0, columnspan=4, sticky='w')

        self.after(100, self.poll)

    def random_seed(self):
        import random
        self.seed.set(str(random.randint(1, 999999)))

    def choose_dir(self):
        d = filedialog.askdirectory(initialdir=self.out_dir.get() or HERE)
        if d:
            self.out_dir.set(d)

    def start(self):
        if self.busy:
            return
        try:
            seed = int(self.seed.get())
            minutes = float(self.minutes.get())
            if minutes <= 0:
                raise ValueError
        except ValueError:
            self.status.set('Seed must be a whole number and minutes a positive number.')
            return
        name = self.name.get().strip() or f'blebbing_{seed}.wav'
        if not name.lower().endswith('.wav'):
            name += '.wav'
        out_dir = self.out_dir.get().strip() or DEFAULT_DIR
        os.makedirs(out_dir, exist_ok=True)
        path = os.path.join(out_dir, name)
        biases = {k: round(v.get(), 3) for k, v in self.macros.items()}

        self.busy = True
        self.button.config(state='disabled')
        self.status.set('Starting…')
        threading.Thread(target=self.work, args=(seed, minutes * 60, path, biases), daemon=True).start()

    def work(self, seed, seconds, path, biases):
        try:
            msg = sound.render(seed, seconds, path, progress=lambda m: self.msgs.put(('status', m)), **biases)
            self.msgs.put(('done', f'Done: {msg}'))
        except Exception as e:  # show any failure in the window rather than crashing
            self.msgs.put(('done', f'Error: {e}'))

    def poll(self):
        try:
            while True:
                kind, msg = self.msgs.get_nowait()
                self.status.set(msg)
                if kind == 'done':
                    self.busy = False
                    self.button.config(state='normal')
        except queue.Empty:
            pass
        self.after(100, self.poll)


if __name__ == '__main__':
    App().mainloop()
