import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { recordarSeguimiento, ultimoSeguimiento, olvidarSeguimiento } from '../../src/services/seguimientoInvitado.mjs';
import { rutaCompra, productoLandingDeCompra, isLandingCheckout } from '../../src/utils/checkoutOrigin.mjs';

test('el origen landing sobrevive al checkout, al carrito y a una recarga', () => {
  const path = rutaCompra({ pathname: '/producto/billetera/landing/', search: '?utm_source=ig' });
  assert.equal(path, '/checkout?landing=billetera');
  const checkout = new URL(path, 'https://www.wala.pe');
  assert.equal(productoLandingDeCompra(checkout), 'billetera');
  assert.equal(isLandingCheckout(checkout), true);
  const cart = new URL(rutaCompra(checkout, '/carrito'), checkout);
  assert.equal(isLandingCheckout(cart), false);
  assert.equal(rutaCompra(cart), path);
});

test('el checkout normal admite invitados sin adoptar el origen de una landing', () => {
  for (const path of ['/producto/billetera', '/tienda?landing=billetera', '/checkout', '/checkout?landing=', '/checkout?landing=a%2Fb']) {
    const loc = new URL(path, 'https://www.wala.pe');
    assert.equal(productoLandingDeCompra(loc), null);
    assert.equal(isLandingCheckout(loc), false);
    assert.equal(rutaCompra(loc), '/checkout');
  }
});

test('Lumi conserva el origen entre carrito, pago y retorno', () => {
  const carrito = new URL('https://www.wala.pe/carrito?catalogo=lumi');
  assert.equal(rutaCompra(carrito), '/checkout?catalogo=lumi');
  assert.equal(rutaCompra(new URL(rutaCompra(carrito), carrito), '/carrito'), carrito.pathname + carrito.search);
});

test('la última clave se puede olvidar y caduca en la pestaña aunque el almacenamiento esté bloqueado', (t) => {
  const reloj = t.mock.method(Date, 'now', () => 1);
  recordarSeguimiento('PD-EJEMPLO', 'CLAVE');
  assert.deepEqual(ultimoSeguimiento(), { numero: 'PD-EJEMPLO', clave: 'CLAVE' });
  olvidarSeguimiento();
  assert.equal(ultimoSeguimiento(), null);
  recordarSeguimiento('PD-EJEMPLO', 'CLAVE');
  reloj.mock.mockImplementation(() => 7200001);
  assert.equal(ultimoSeguimiento(), null);
});

let server, PaginaCheckout, ReciboInvitado;
before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  ({ default: ReciboInvitado } = await server.ssrLoadModule('/src/components/cuenta/ReciboInvitado.jsx'));
  ({ PaginaCheckout } = await server.ssrLoadModule('/src/componentes/kit/paginas/Checkout.jsx'));
});
after(async () => server?.close());
const render = (props) => renderToStaticMarkup(React.createElement(PaginaCheckout, {
  items: [{ id: 'a', nombre: 'Billetera', precio: 120, cantidad: 1 }], ...props,
}));

test('el envío en toda la tienda permite continuar sin cuenta y pide los datos de contacto', () => {
  const html = render({});
  assert.match(html, /Continuar al pago/);
  assert.match(html, /Correo/);
  assert.doesNotMatch(html, /Inicia sesión para pagar|Para pagar necesitas tu cuenta/);
  assert.match(html, /Puedes comprar sin cuenta/);
  assert.match(render({ sesion: true }), /Continuar al pago/);
});

test('el comprobante invitado no obliga a abrir una cuenta para ver pedidos', () => {
  const props = { listo: { numero: 'PD-PRUEBA', metodo: 'tarjeta' } };
  const reciboInvitado = React.createElement(ReciboInvitado, { numero: props.listo.numero, clave: 'ABCD1234ABCD1234ABCD1234' });
  const html = render({ ...props, reciboInvitado });
  assert.match(html, /ABCD-1234-ABCD-1234-ABCD-1234/);
  assert.match(html, /Seguir mi pedido/);
  assert.match(html, /href="\/seguimiento"/);
  assert.doesNotMatch(html, /href="[^"]*ABCD/);
  const wa = render({ listo: { ...props.listo, metodo: 'whatsapp' }, reciboInvitado });
  assert.match(wa, /Tu pedido está creado/);
  assert.doesNotMatch(wa, /Pago aprobado/);
  assert.match(html, /Pago aprobado/);
  assert.match(html, /PD-PRUEBA/);
  assert.match(html, /Seguir comprando/);
  assert.doesNotMatch(html, /Ver mi pedido/);
  assert.match(render({ ...props, sesion: true }), /Ver mi pedido/);
});
