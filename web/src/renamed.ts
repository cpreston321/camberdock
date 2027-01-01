// The panel was called Stackberth. Settings a browser saved under that name move over once.
for (const kind of ['localStorage', 'sessionStorage'] as const) {
  try {
    const store = window[kind]
    for (const old of Object.keys(store).filter((key) => key.startsWith('stackberth-'))) {
      const key = old.replace('stackberth-', 'camberdock-')
      if (store.getItem(key) === null) store.setItem(key, store.getItem(old)!)
      store.removeItem(old)
    }
  } catch {}
}

export {}
