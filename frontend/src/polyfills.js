import { install as installEd25519 } from "@solana/webcrypto-ed25519-polyfill";

// Navegadores viejos (p. ej. Chrome de Android sin actualizar) no traen estos métodos de array y la app se cae al cargar.
// Va como primer import de main.jsx para que esté antes que cualquier otro módulo.
const def = (proto, name, fn) => {
  if (!proto[name]) Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true });
};
for (const P of [Array.prototype, String.prototype]) {
  def(P, "at", function (i) {
    const n = Math.trunc(i) || 0;
    return this[n < 0 ? this.length + n : n];
  });
}
def(Array.prototype, "findLast", function (fn, self) {
  for (let i = this.length - 1; i >= 0; i--) if (fn.call(self, this[i], i, this)) return this[i];
});
def(Array.prototype, "findLastIndex", function (fn, self) {
  for (let i = this.length - 1; i >= 0; i--) if (fn.call(self, this[i], i, this)) return i;
  return -1;
});
def(Array.prototype, "toSorted", function (cmp) { return Array.prototype.slice.call(this).sort(cmp); });
def(Array.prototype, "toReversed", function () { return Array.prototype.slice.call(this).reverse(); });
def(Object, "hasOwn", (o, k) => Object.prototype.hasOwnProperty.call(o, k));

// Ed25519 in WebCrypto (session keys, PDA checks) is recent: Chrome 137, Safari 17, Firefox 129. Older browsers get a JS
// implementation; the ones that have it keep the native one.
installEd25519();
