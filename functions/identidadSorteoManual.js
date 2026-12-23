"use strict";

const { createHash } = require("node:crypto");

// El alta y la consulta pública deben interpretar exactamente los mismos datos.
const metodos = ["Yape", "Plin", "Transferencia", "Efectivo"];
const texto = valor => typeof valor === "string" ? valor.trim().replace(/\s+/g, " ") : "";
const claveNombre = nombre => texto(nombre).toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const nombreValido = nombre => nombre.length >= 3 && nombre.length <= 100 && /\p{L}/u.test(nombre);
const celularPeru = valor => texto(valor).replace(/[ ()-]/g, "").replace(/^\+?51(?=9\d{8}$)/, "");
const operacionValida = valor => /^[A-Z0-9][A-Z0-9 ._-]{0,49}$/.test(valor);

// Mantener el identificador de las reservas existentes, incluidos los ceros iniciales.
function reservaOperacion(metodo, operacion) {
  const valor = metodo + "|" + operacion.replace(/[^A-Z0-9]/g, "");
  return "op-" + createHash("sha256").update(valor).digest("hex");
}

module.exports = { metodos, texto, claveNombre, nombreValido, celularPeru, operacionValida, reservaOperacion };
