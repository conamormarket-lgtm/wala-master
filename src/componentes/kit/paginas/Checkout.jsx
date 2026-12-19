import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'framer-motion';
import { ArrowLeft, ArrowRight, CreditCard, MessageCircle, Globe2, MapPin, Plus, Heart, PartyPopper, Smile, CalendarHeart, ShoppingBag, Package, Gift } from 'lucide-react';
import Boton from '../Boton';
import { Enlace } from '../Enlace';
import { Aviso, EstadoVacio } from '../Feedback';
import { Campo, Casilla, Interruptor } from '../Formulario';
import { Trazo } from '../Marca';
import { BloqueSeccion } from '../Seccion';
import { EsqueletoPagina } from '../Esqueletos';
import { Texto, useTexto } from '../Traduccion';
import { soles } from '../TarjetaProducto';
import { CARAS_KAPI } from '../piezas/Flotantes';
import { ListaEleccion } from '../piezas/Cuenta';
import { TarjetaDireccion } from '../piezas/TarjetaDireccion';
import { CamposDireccion, validarDireccion, cambiarDireccion, documentoDe } from '../piezas/Direccion';
import { PasosCompra, ResumenCompra, MetodoPago } from '../piezas/Checkout';
import { AvisoInvitador } from '../piezas/Bienvenida';
import { saldoAplicable } from '../../../utils/primeraCompra';
import { PagoTarjeta, PagoPaypal } from '../piezas/Pago';
import { TextoResaltado } from '../piezas/TextoResaltado';
import { topeMonedasCheckout, repartoTopeCupon } from '../../../utils/topeMonedas';
import s from './Checkout.module.css';

/*
 * El checkout (/checkout): a dónde va (una dirección guardada o una nueva),
 * si es un regalo, y después cómo pagar (tarjeta, o Yape, Plin y
 * transferencia con un asesor por WhatsApp; fuera del Perú, PayPal). A la
 * derecha (arriba y plegado en el celular), el resumen con las monedas y el
 * cupón. Los cobros, el pedido y el cupón los hace la tienda por props.
 */

// Los valores son los que guarda el pedido (giftSticker) y lee "Abrir el regalo".
const STICKERS = [
  { valor: 'kapi-love', texto: 'Amor', icono: <Heart aria-hidden="true" /> },
  { valor: 'kapi-party', texto: 'Fiesta', icono: <PartyPopper aria-hidden="true" /> },
  { valor: 'kapi-smile', texto: 'Feliz', icono: <Smile aria-hidden="true" /> },
];

/**
 * Las cuentas del resumen (con o sin las monedas). En la semana de bienvenida
 * (`bienvenida.enPausa`) no hay monedas ni cupón, y el saldo de bienvenida paga
 * productos hasta su tope sin dejar el pedido en S/ 0 (utils/primeraCompra, la
 * misma cuenta que el servidor).
 */
const cuentasDe = ({ items, usar: usarPedido, saldo, cupon: cuponPedido, reglaEnvio, bienvenida, usarSaldo }) => {
  const pausa = Boolean(bienvenida?.enPausa);
  // Mientras se sabe si está en su semana (bienvenida.cargando), ni monedas ni cupón.
  const bloqueados = pausa || Boolean(bienvenida?.cargando);
  const cupon = bloqueados ? null : cuponPedido;
  const usar = bloqueados ? false : usarPedido;
  const subtotal = items.reduce((tot, it) => tot + it.precio * it.cantidad, 0);
  // Tope de monedas: el de la marca de cada producto (topeMonedas: un % o
  // monedas por producto; sin él, la mitad). La misma cuenta que hace el
  // servidor al preparar el pago.
  const tope = topeMonedasCheckout(items.map((it) => ({ importe: it.precio * it.cantidad, cantidad: it.cantidad, tope: it.topeMonedas })));
  // Monedas + cupón no pasan ese tope: el cupón va primero y las monedas usan lo
  // que quede (repartoTopeCupon, la misma regla del servidor).
  const reparto = repartoTopeCupon({ topeMonedas: tope, descuentoCupon: cupon?.descuento, tipoCupon: cupon?.tipo, envioGratis: cupon?.envioGratis, topeCupon: cupon?.topeCupon });
  const maximo = reparto.maxMonedas;
  const descuentoMonedas = usar ? Math.min(saldo || 0, maximo) : 0;
  const descuentoCupon = reparto.descuentoCupon;
  const envioBase = subtotal > reglaEnvio.gratisDesde ? 0 : reglaEnvio.costo;
  const envio = cupon?.envioGratis ? 0 : envioBase;
  const maximoSaldo = pausa ? saldoAplicable({ disponible: bienvenida.saldo, tope: bienvenida.tope, subtotal, envio }) : 0;
  const descuentoSaldo = pausa && usarSaldo ? maximoSaldo : 0;
  return {
    subtotal, maximo, tope, descuentoMonedas, descuentoCupon, envioBase, envio, maximoSaldo, descuentoSaldo,
    total: Math.round((Math.max(0, subtotal - descuentoMonedas - descuentoCupon - descuentoSaldo) + envio) * 100) / 100,
  };
};

const correoValido = (c) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(c || '').trim());

/** La nota de quien llega con un enlace de invitación (los textos de NotaInvitacion de la tienda). */
const textoInvitacion = ({ nombre, aceptada }) => {
  if (aceptada) {
    const quien = nombre || 'quien te invitó';
    return `Es tu primera compra con la invitación de ${quien}. Cuando la recibas, ${quien} gana monedas. A ti no te cuesta nada.`;
  }
  return nombre
    ? `Compras con la invitación de ${nombre}. Cuando recibas tu pedido, ${nombre} gana monedas. A ti no te cuesta nada.`
    : 'Compras con una invitación. Cuando recibas tu pedido, quien te invitó gana monedas. A ti no te cuesta nada.';
};

/**
 * La página.
 *  - items: los elegidos del carrito [{ id, imagen, nombre, variante, precio,
 *    cantidad, topeMonedas }] (topeMonedas: lo que se puede pagar con monedas,
 *    el de su marca: { tipo: 'pct' | 'monedas', valor } o un número = %; sin
 *    él, la mitad) · incompletos: nombres de los que no tienen color o talla
 *  - sesion · perfil: { nombre, tipoDocumento, documento, telefono, email, pais }
 *  - direcciones: las guardadas (direccionDesdeFirestore) · lugares · paises
 *    ([{ valor, texto, prefijo }]: con prefijo, el teléfono va con el del país)
 *  - reglas: 'cuenta' | 'checkout' (las de la tienda, más laxas; ver
 *    validarDireccion)
 *  - inicial: { direccion, correo, regalo } lo que ya estaba llenado (el
 *    borrador al volver de iniciar sesión, lo recordado en el equipo): con una
 *    dirección escrita, abre en el formulario · paisSugerido: el país
 *    detectado (se pone si el cliente no eligió otro)
 *  - envio: { costo, gratisDesde } (gratis en compras de MÁS de gratisDesde)
 *  - monedas: { saldo, cargando } (se usan hasta el tope de los items)
 *  - onCupon(codigo, { subtotal, subtotalProductos, envio }): promesa →
 *    { codigo, texto, descuento, envioGratis, aviso } (subtotal: ya sin las
 *    monedas; el envío, sin el cupón)
 *  - onPreparar(datos): promesa → { numero } (prepara el pago; aún no hay pedido)
 *  - pago: { onTarjeta(total), onWhatsApp(marcaId?), onPaypal(totalUsd),
 *    marcas: [{ id, nombre, cantidad }] (más de una: un envío por marca),
 *    usd(total), local(total, pais) (el equivalente en la moneda del país, texto),
 *    botonesPaypal (los del SDK de PayPal), botonTarjeta (el botón de la
 *    tienda: la ventana de Culqi con PagoTarjeta), tarjetaFallo,
 *    tarjetas: las guardadas [{ id, marca, ultimos4, tipo, banco }] ·
 *    onTarjetaGuardada(id, total) · onGuardarTarjeta (con él, la casilla
 *    "Guardar esta tarjeta") } — promesas; la de la tarjeta falla si no se cobró
 *  - listo: { metodo, numero } la tienda avisa que ya se pagó (la tarjeta, que
 *    cobra después de cerrar su ventana) · onListo(metodo): al mostrar "listo"
 *  - onPaso(n): al cambiar de paso (0 envío, 1 pago, 2 listo)
 *  - entrega: { fecha, ocasion, destinatario, aviso } (un regalo de una lista de deseos)
 *  - invitacion: { nombre, aceptada } (compra con un enlace de invitación)
 *  - bienvenida: { cargando } mientras se sabe (monedas y cupón esperan), o
 *    { enPausa, saldo, tope, venceMs, invitador } la semana de
 *    bienvenida (piezas/Bienvenida): monedas y cupones en pausa, el saldo paga
 *    productos hasta `tope`; invitador: { nombre, premio, genera, motivo, falta }
 *    (props de AvisoInvitador: si la compra le da el premio a quien invitó)
 *  - reciboInvitado: acceso privado al seguimiento después de crear el pedido.
 *  - deposito: instrucciones de pago manual de la marca después de confirmar.
 *  - urlCarrito, urlTienda, urlPedidos, urlLogin · estado: 'cargando'
 *  - vacio: { titulo, texto, boton, url } sin nada que pagar (por defecto, el
 *    carrito vacío; la tienda avisa si hay productos pero ninguno elegido)
 */
export function PaginaCheckout({
  items = [], incompletos = [], sesion = false, reciboInvitado, deposito, perfil = {}, direcciones = [], lugares = {}, paises, reglas = 'cuenta',
  inicial = {}, paisSugerido,
  envio: reglaEnvio = { costo: 15, gratisDesde: 200 }, monedas = {}, onCupon, onPreparar, pago = {},
  listo, onListo, onPaso,
  entrega, invitacion, bienvenida, urlCarrito = '/carrito', urlTienda = '/tienda', urlPedidos = '/cuenta/pedidos', urlLogin = '/login', onEntrar,
  estado, vacio,
}) {
  const principal = direcciones.find((d) => d.principal) || direcciones[0];
  const nueva = () => ({
    nombre: perfil.nombre || '', tipoDocumento: perfil.tipoDocumento || 'DNI', documento: perfil.documento || '',
    telefono: perfil.telefono || '', pais: perfil.pais || 'PE', ciudad: 'Lima', departamento: '', provincia: '', distrito: '', direccion: '',
  });
  // Una dirección ya escrita (el borrador) gana sobre la guardada: se abre en el formulario.
  const conInicial = Boolean(inicial.direccion?.direccion || inicial.direccion?.distrito);
  const [modo, setModo] = useState(principal && !conInicial ? 'tarjeta' : 'formulario');
  const [elegida, setElegida] = useState(principal?.id);
  const [form, setForm] = useState(() => ({ ...nueva(), ...(inicial.direccion || {}) }));
  const lleno = (d) => Boolean(String(d.nombre || '').trim() && String(d.documento || '').trim() && String(d.telefono || '').trim());
  const [verDestinatario, setVerDestinatario] = useState(() => !(sesion && lleno({ ...nueva(), ...(inicial.direccion || {}) })));
  const [correo, setCorreo] = useState(inicial.correo ?? perfil.email ?? '');
  // Con cuenta se guarda la dirección; sin cuenta, recordar los datos es opt-in (puede ser un equipo ajeno).
  const [guardar, setGuardar] = useState(sesion);
  const [regalo, setRegalo] = useState(() => ({
    activo: inicial.regalo?.activo ?? Boolean(entrega),
    destinatario: inicial.regalo?.destinatario || entrega?.destinatario || '',
    mensaje: inicial.regalo?.mensaje || '',
    sticker: inicial.regalo?.sticker || 'kapi-love',
  }));
  const [errores, setErrores] = useState({});
  const [error, setError] = useState('');
  const [usarMonedas, setUsarMonedas] = useState(false);
  const [usarSaldo, setUsarSaldo] = useState(true);
  const [cupon, setCupon] = useState(null);
  const [paso, setPaso] = useState(0);
  const [pedido, setPedido] = useState(null);
  const [ocupado, setOcupado] = useState(null);
  const [tarjetaFallo, setTarjetaFallo] = useState(false);
  const [guardarTarjeta, setGuardarTarjeta] = useState(false);
  const [enviadas, setEnviadas] = useState([]);
  const [resumenAbierto, setResumenAbierto] = useState(false);
  const raiz = useRef(null);
  const paisTocado = useRef(false);
  const modoAntesDeLista = useRef('tarjeta');
  const reducir = useReducedMotion();
  const t = {
    direcciones: useTexto('Tus direcciones'), sticker: useTexto('Sticker de Walito'), editar: useTexto('Editar'),
  };

  const cuentas = useMemo(
    () => cuentasDe({ items, usar: usarMonedas, saldo: monedas.saldo, cupon, reglaEnvio, bienvenida, usarSaldo }),
    [items, usarMonedas, monedas.saldo, cupon, reglaEnvio, bienvenida, usarSaldo],
  );
  // Lo último que se mandó a preparar (para volver a prepararlo si cambian las monedas en el pago).
  const preparados = useRef(null);

  // El país detectado, si el cliente no eligió otro ni venía uno escrito.
  useEffect(() => {
    if (!paisSugerido || paisTocado.current || inicial.direccion?.pais) return;
    setForm((f) => (f.pais === paisSugerido ? f : cambiarDireccion(f, 'pais', paisSugerido)));
  }, [paisSugerido]); // eslint-disable-line react-hooks/exhaustive-deps

  // "Listo" lo puede poner la tienda (la tarjeta cobra después de cerrar su ventana).
  const enListo = paso === 2 || Boolean(listo);
  const pasoVisible = enListo ? 2 : paso;
  const onListoRef = useRef(onListo);
  onListoRef.current = onListo;
  const onPasoRef = useRef(onPaso);
  onPasoRef.current = onPaso;
  const pasoMostrado = estado !== 'cargando' && (items.length > 0 || enListo);
  useEffect(() => {
    if (!pasoMostrado) return;
    onPasoRef.current?.(pasoVisible);
    if (pasoVisible === 2) onListoRef.current?.(listo?.metodo || pedido?.metodo);
    // Al cambiar de paso, la vista vuelve al principio (las opciones de pago quedaban abajo).
    if (pasoVisible > 0) raiz.current?.scrollIntoView?.({ behavior: reducir ? 'auto' : 'smooth', block: 'start' });
  }, [pasoVisible, pasoMostrado]); // eslint-disable-line react-hooks/exhaustive-deps

  if (estado === 'cargando') return <EsqueletoPagina forma="checkout" sesion={sesion} />;
  if (!items.length && !enListo) {
    return (
      <BloqueSeccion ajustes={{ paddingTop: '2rem', paddingBottom: '2.5rem' }}>
        <div className={s.estado}>
          <EstadoVacio imagen={CARAS_KAPI.hambre} titulo={<Texto>{vacio?.titulo || 'Tu carrito está vacío'}</Texto>} texto={<Texto>{vacio?.texto || 'Agrega lo que te guste y vuelve para pagar.'}</Texto>}>
            <Boton to={vacio?.url || urlTienda} icono={<ShoppingBag aria-hidden="true" />}><Texto>{vacio?.boton || 'Ir a la tienda'}</Texto></Boton>
          </EstadoVacio>
        </div>
      </BloqueSeccion>
    );
  }

  const direccion = modo === 'formulario' ? form : direcciones.find((d) => d.id === elegida) || principal;
  const fuera = direccion?.pais && direccion.pais !== 'PE';
  const pedirCorreo = !sesion || !perfil.email;

  const cambiar = (campo, v) => {
    if (campo === 'pais') paisTocado.current = true;
    setForm((f) => cambiarDireccion(f, campo, v));
    setErrores((x) => ({ ...x, [campo]: undefined }));
  };
  const cambiarRegalo = (campo) => (e) => {
    const v = typeof e === 'string' ? e : e.target.value;
    setRegalo((r) => ({ ...r, [campo]: v }));
    setErrores((x) => ({ ...x, [`regalo_${campo}`]: undefined }));
  };
  const abrirFormulario = (d) => {
    setForm(d);
    setGuardar(true);
    setVerDestinatario(!(sesion && lleno(d)));
    setModo('formulario');
  };
  const abrirLista = () => { modoAntesDeLista.current = modo; setModo('lista'); };
  const cancelarLista = () => setModo(modoAntesDeLista.current === 'formulario' || !principal ? 'formulario' : 'tarjeta');

  const continuar = async (e) => {
    e.preventDefault();
    const encontrados = modo === 'formulario' ? validarDireccion(form, { reglas }) : {};
    if (pedirCorreo && !correoValido(correo)) encontrados.correo = correo ? 'Escribe un correo válido.' : 'Escribe tu correo de compra.';
    if (regalo.activo && !regalo.destinatario.trim()) encontrados.regalo_destinatario = 'Escribe para quién es.';
    if (regalo.activo && !regalo.mensaje.trim()) encontrados.regalo_mensaje = 'Escribe un mensaje.';
    setErrores(encontrados);
    if (Object.keys(encontrados).length) {
      if (encontrados.nombre || encontrados.documento || encontrados.telefono) setVerDestinatario(true);
      setError('Revisa los campos marcados en rojo para continuar.');
      return;
    }
    if (incompletos.length) { setError(`Falta elegir color o talla en: ${incompletos.join(', ')}. Ábrelo desde el carrito y elígelos.`); return; }
    setError('');
    setOcupado('preparar');
    try {
      const datos = {
        direccion, correo: pedirCorreo ? correo.trim() : perfil.email, guardar: modo === 'formulario' && guardar,
        regalo: regalo.activo ? regalo : null, monedas: cuentas.descuentoMonedas, cupon: bienvenida?.enPausa || bienvenida?.cargando ? undefined : cupon?.codigo, descuentoCupon: cuentas.descuentoCupon, total: cuentas.total,
        saldoBienvenida: cuentas.descuentoSaldo,
      };
      const r = await onPreparar?.(datos);
      preparados.current = datos;
      setPedido({ numero: r?.numero });
      setTarjetaFallo(false);
      setPaso(1);
    } catch (err) {
      setError(err?.message || 'No pudimos preparar el pago. Intenta nuevamente.');
    } finally {
      setOcupado(null);
    }
  };

  // Ya en el pago, las monedas (o el saldo de bienvenida) se pueden prender o
  // apagar: se vuelve a preparar el pago con el total nuevo (antes quedaban
  // bloqueadas hasta "Cambiar el envío").
  const cambiarEnPago = (cual) => async (usar) => {
    if (ocupado || !preparados.current) return;
    const conSaldo = cual === 'saldo';
    const nuevas = cuentasDe({
      items, usar: conSaldo ? usarMonedas : usar, saldo: monedas.saldo, cupon, reglaEnvio, bienvenida, usarSaldo: conSaldo ? usar : usarSaldo,
    });
    const datos = {
      ...preparados.current, guardar: false, monedas: nuevas.descuentoMonedas, saldoBienvenida: nuevas.descuentoSaldo, total: nuevas.total, motivo: 'monedas',
    };
    const setUsar = conSaldo ? setUsarSaldo : setUsarMonedas;
    setUsar(usar);
    setError('');
    setOcupado('preparar');
    try {
      const r = await onPreparar?.(datos);
      preparados.current = datos;
      setPedido({ numero: r?.numero });
      setTarjetaFallo(false);
    } catch (err) {
      setUsar(!usar);
      setError(err?.message || (conSaldo ? 'No pudimos cambiar el saldo. Intenta nuevamente.' : 'No pudimos cambiar las monedas. Intenta nuevamente.'));
    } finally {
      setOcupado(null);
    }
  };

  const pagar = async (metodo, fn, ...args) => {
    setOcupado(metodo);
    try {
      await fn?.(...args);
      setPedido((p) => ({ ...p, metodo }));
      setPaso(2);
    } catch (err) {
      if (metodo === 'tarjeta') setTarjetaFallo(true);
      setError(err?.message || (metodo === 'whatsapp' ? 'No pudimos crear tu pedido. No se abrió WhatsApp; inténtalo nuevamente.' : 'El pago no pudo completarse.'));
    } finally {
      setOcupado(null);
    }
  };

  /* ── Listo ── */
  if (enListo) {
    const metodo = listo?.metodo || pedido?.metodo;
    const porDeposito = metodo === 'deposito';
    const porWhatsApp = metodo === 'whatsapp' || metodo === 'marcas' || porDeposito;
    const numero = listo?.numero || pedido?.numero;
    return (
      <BloqueSeccion ajustes={{ paddingTop: '2rem', paddingBottom: '2.5rem' }}>
        <div ref={raiz} className={s.listo} data-componente="PaginaCheckout">
          <img src={CARAS_KAPI.feliz} alt="" width="120" height="120" />
          <h1 className={s.listoTitulo}><Texto>{porWhatsApp ? '¡Tu pedido está creado!' : '¡Pago aprobado!'}</Texto><Trazo className={s.trazo} /></h1>
          {numero && <p className={s.numero}><TextoResaltado resaltar={[numero]}>{`Pedido ${numero}`}</TextoResaltado></p>}
          <p className={s.listoTexto}>
            <Texto>
              {porDeposito
                ? 'Deposita el total y envía tu comprobante a Lumi para que confirme el pago.'
                : porWhatsApp
                ? 'Termina el pago con el asesor en WhatsApp. Cuando lo confirme, tu pedido pasa a producción.'
                : 'Recibimos tu pago. Puedes consultar aquí el avance de tu pedido.'}
            </Texto>
          </p>
          {porDeposito && deposito}
          {reciboInvitado}
          <div className={s.listoBotones}>
            {sesion && <Boton to={urlPedidos} icono={<Package aria-hidden="true" />}><Texto>Ver mi pedido</Texto></Boton>}
            <Boton to={urlTienda} variante="contorno"><Texto>Seguir comprando</Texto></Boton>
          </div>
        </div>
      </BloqueSeccion>
    );
  }

  const usd = pago.usd ? pago.usd(cuentas.total) : null;
  const local = fuera && pago.local ? pago.local(cuentas.total, direccion?.pais) : null;
  const variasMarcas = (pago.marcas || []).length > 1;
  const fallo = tarjetaFallo || Boolean(pago.tarjetaFallo);
  const editando = modo === 'formulario' && form.id;

  return (
    <BloqueSeccion ajustes={{ paddingTop: '1.25rem', paddingBottom: '2.5rem' }}>
      <div ref={raiz} className={s.pagina} data-componente="PaginaCheckout">
        <header className={s.cabeza}>
          <h1 className={s.titulo}><Texto>Finalizar compra</Texto></h1>
          <PasosCompra pasos={['Envío', 'Pago']} actual={paso} />
        </header>

        <div className={s.cuerpo}>
          <aside className={s.lado}>
            <ResumenCompra
              items={items}
              subtotal={cuentas.subtotal}
              descuentoMonedas={cuentas.descuentoMonedas}
              descuentoSaldo={cuentas.descuentoSaldo}
              // El cupón con lo que de verdad descuenta (recortado al tope de la marca).
              cupon={cupon && !bienvenida?.enPausa ? { ...cupon, descuento: cuentas.descuentoCupon } : null}
              envio={cuentas.envio}
              gratisDesde={reglaEnvio.gratisDesde}
              total={cuentas.total}
              abierto={resumenAbierto}
              onAlternar={() => setResumenAbierto((a) => !a)}
              monedas={!sesion ? undefined : { saldo: monedas.saldo || 0, maximo: cuentas.maximo, usar: usarMonedas, onUsar: paso === 0 ? setUsarMonedas : cambiarEnPago('monedas'), cargando: monedas.cargando || Boolean(bienvenida?.cargando), sesion, urlLogin, bloqueado: Boolean(ocupado), enPausa: Boolean(bienvenida?.enPausa) }}
              saldoBienvenida={bienvenida?.enPausa && bienvenida.saldo > 0 ? {
                saldo: bienvenida.saldo, maximo: cuentas.maximoSaldo, usar: usarSaldo, venceMs: bienvenida.venceMs,
                onUsar: paso === 0 ? setUsarSaldo : cambiarEnPago('saldo'), bloqueado: Boolean(ocupado),
              } : undefined}
              /* Ya en el pago, el cupón queda como se preparó (para cambiarlo, "Cambiar el envío"). */
              cupones={!sesion ? undefined : bienvenida?.cargando ? { cargando: true } : bienvenida?.enPausa ? { enPausa: true } : onCupon && (paso === 0 || cupon) ? {
                aplicado: cupon,
                onAplicar: async (c) => setCupon(await onCupon(c, { subtotal: cuentas.subtotal, subtotalProductos: cuentas.subtotal, envio: cuentas.envioBase })),
                onQuitar: paso === 0 ? () => setCupon(null) : undefined,
              } : undefined}
              pie={(
                <>
                  {bienvenida?.invitador
                    ? <AvisoInvitador {...bienvenida.invitador} />
                    : invitacion && <p className={s.invitacion}><Gift aria-hidden="true" /> <Texto>{textoInvitacion(invitacion)}</Texto></p>}
                  {fuera && local && <p className={s.nota}><TextoResaltado resaltar={[local]}>{`Equivalente aprox.: ${local}`}</TextoResaltado></p>}
                  {fuera && usd != null && <p className={s.nota}><TextoResaltado resaltar={[`US$ ${usd.toFixed(2)}`]}>{`Pagarás por PayPal: US$ ${usd.toFixed(2)}. El cobro internacional es en dólares.`}</TextoResaltado></p>}
                </>
              )}
            />
          </aside>

          <div className={s.principal}>
            {paso === 0 ? (
              <form className={s.tarjeta} onSubmit={continuar} noValidate>
                <h2 className={s.subtitulo}>
                  <Texto>{modo === 'tarjeta' || modo === 'lista' ? 'Enviar a' : editando ? 'Editar dirección' : direcciones.length ? 'Nueva dirección' : 'Datos de envío'}</Texto>
                </h2>

                {modo === 'tarjeta' && direccion && (
                  <div className={s.elegida}>
                    <TarjetaDireccion
                      nombre={direccion.nombre}
                      direccion={direccion.direccion}
                      lugar={lugares.legible?.(direccion)}
                      documento={direccion.documento ? documentoDe(direccion) : ''}
                      telefono={direccion.telefono}
                      principal={direccion.principal}
                    />
                    <Boton variante="contorno" tamano="sm" onClick={abrirLista}><Texto>Cambiar</Texto></Boton>
                  </div>
                )}

                {modo === 'lista' && (
                  <>
                    <ListaEleccion
                      etiqueta={t.direcciones}
                      valor={elegida}
                      onElegir={(id) => { setElegida(id); setModo('tarjeta'); }}
                      opciones={direcciones.map((d) => ({
                        valor: d.id,
                        texto: d.principal ? <>{d.nombre} · <Texto>Principal</Texto></> : d.nombre,
                        detalle: `${d.direccion}, ${d.distrito} · ${d.telefono}`,
                        icono: <MapPin aria-hidden="true" />,
                        // Editarla desde aquí (los cambios se guardan en «Mis direcciones»).
                        accion: { texto: t.editar, etiqueta: `${t.editar} · ${d.nombre}`, onClick: () => abrirFormulario({ ...d }) },
                      }))}
                    />
                    <div className={s.filaBotones}>
                      <Boton variante="fantasma" tamano="sm" icono={<Plus aria-hidden="true" />} onClick={() => abrirFormulario(nueva())}><Texto>Agregar una dirección nueva</Texto></Boton>
                      <Boton variante="fantasma" tamano="sm" onClick={cancelarLista}><Texto>Cancelar</Texto></Boton>
                    </div>
                  </>
                )}

                {modo === 'formulario' && (
                  <>
                    {direcciones.length > 0 && (
                      <button type="button" className={s.volverLista} onClick={abrirLista}><ArrowLeft aria-hidden="true" /> <Texto>Usar una dirección guardada</Texto></button>
                    )}
                    <CamposDireccion
                      valor={form}
                      onCambiar={cambiar}
                      errores={errores}
                      lugares={lugares}
                      paises={paises}
                      verDestinatario={verDestinatario}
                      onVerDestinatario={() => setVerDestinatario(true)}
                    />
                    <Casilla
                      activo={guardar}
                      onChange={setGuardar}
                      etiqueta={!sesion ? 'Recordar mis datos en este dispositivo' : editando ? 'Guardar los cambios en esta dirección' : 'Guardar esta dirección en mi cuenta'}
                      descripcion={!sesion ? 'No lo marques si la computadora o el celular no es tuyo.' : editando ? 'Se actualiza en «Mis direcciones».' : 'La verás la próxima vez y en «Mis direcciones».'}
                    />
                  </>
                )}

                {pedirCorreo && (
                  <Campo
                    etiqueta="Correo"
                    type="email"
                    placeholder="correo@ejemplo.com"
                    value={correo}
                    onChange={(e) => { setCorreo(e.target.value); setErrores((x) => ({ ...x, correo: undefined })); }}
                    error={errores.correo}
                    ayuda={errores.correo ? undefined : 'Usa tu correo de comprador, incluso si es un regalo. Al verificarlo en tu cuenta verás tus pedidos.'}
                    autoComplete="email"
                  />
                )}

                {/* Es un regalo: una experiencia digital para quien lo recibe. */}
                <div className={[s.regalo, regalo.activo && s.regaloActivo].filter(Boolean).join(' ')}>
                  <Interruptor
                    activo={regalo.activo}
                    onChange={(v) => setRegalo((r) => ({ ...r, activo: v }))}
                    etiqueta={<Texto>Es un regalo (gratis)</Texto>}
                    descripcion={<Texto>Quien lo recibe abre un mensaje tuyo con Walito en su celular.</Texto>}
                  />
                  {entrega && (
                    <Aviso tipo="info" compacto icono={<CalendarHeart aria-hidden="true" />}>
                      {`Entrega programada para el ${entrega.fecha}${entrega.ocasion ? ` · ${entrega.ocasion}` : ''}.${entrega.aviso ? ` ${entrega.aviso}` : ''}`}
                    </Aviso>
                  )}
                  {regalo.activo && (
                    <div className={s.regaloCampos}>
                      <Campo etiqueta="Para" placeholder="Ej.: María" value={regalo.destinatario} onChange={cambiarRegalo('destinatario')} error={errores.regalo_destinatario} />
                      {/* Crece solo con lo escrito y cuenta las letras (Campo multilinea). */}
                      <Campo
                        etiqueta="Tu mensaje"
                        error={errores.regalo_mensaje}
                        multilinea={3}
                        maxLength={200}
                        placeholder="Escribe algo especial…"
                        value={regalo.mensaje}
                        onChange={cambiarRegalo('mensaje')}
                      />
                      <div className={s.grupo}>
                        <span className={s.rotulo}><Texto>Cómo te acompaña Walito</Texto></span>
                        <ListaEleccion etiqueta={t.sticker} opciones={STICKERS.map((x) => ({ ...x, texto: <Texto>{x.texto}</Texto> }))} valor={regalo.sticker} onElegir={cambiarRegalo('sticker')} />
                      </div>
                    </div>
                  )}
                </div>

                {error && <Aviso tipo="error" compacto>{error}</Aviso>}

                {!sesion && (
                  <p className={s.entrar} role="note">
                    <strong><Texto>Puedes comprar sin cuenta.</Texto></strong>{' '}
                    <Texto>Al terminar recibirás una clave para seguir tu pedido.</Texto>{' '}
                    <Enlace to={urlLogin} onClick={() => onEntrar?.(urlLogin, { direccion: form, correo, regalo })}><Texto>Iniciar sesión</Texto></Enlace>
                  </p>
                )}
                <div className={s.botones}>
                  <Boton to={urlCarrito} variante="fantasma" icono={<ArrowLeft aria-hidden="true" />}><Texto>Volver al carrito</Texto></Boton>
                  <Boton type="submit" tamano="lg" cargando={ocupado === 'preparar'} iconoFin={<ArrowRight aria-hidden="true" />}>
                    <Texto>{ocupado === 'preparar' ? 'Preparando tu pago…' : 'Continuar al pago'}</Texto>
                  </Boton>
                </div>
              </form>
            ) : (
              <div className={[s.tarjeta, ocupado === 'preparar' && s.preparando].filter(Boolean).join(' ')} aria-busy={ocupado === 'preparar' || undefined}>
                <div className={s.pagoCabeza}>
                  <span>
                    <small><Texto>Elige cómo pagar</Texto></small>
                    <strong className={s.monto}>{fuera && usd != null ? `US$ ${usd.toFixed(2)}` : soles(cuentas.total)}</strong>
                    <span className={s.pedido}><Texto>{`Pedido ${pedido?.numero || ''} · a nombre de ${direccion?.nombre || ''}`}</Texto></span>
                  </span>
                  <button type="button" className={s.volverLista} onClick={() => { setPaso(0); setError(''); }}><ArrowLeft aria-hidden="true" /> <Texto>Cambiar el envío</Texto></button>
                </div>

                <MetodoPago
                  destacado
                  icono={<MessageCircle aria-hidden="true" />}
                  titulo={fuera ? 'Coordinar por WhatsApp' : 'Yape, Plin o transferencia'}
                  texto={pago.onDeposito ? 'Consulta las cuentas de Lumi y envía tu comprobante por WhatsApp.' : fuera ? 'Un asesor recibe tu pedido y te indica cómo pagar desde tu país.' : 'Te atendemos por WhatsApp: un asesor recibe tu pedido y te indica cómo pagar.'}
                >
                  {pago.onDeposito ? (
                    <Boton bloque tamano="lg" cargando={ocupado === 'deposito'} onClick={() => pagar('deposito', pago.onDeposito)}>
                      <Texto>Crear pedido y ver cuentas de Lumi</Texto>
                    </Boton>
                  ) : variasMarcas ? (
                    <>
                      <p className={s.nota}><Texto>Tu pedido tiene productos de varias marcas. Envía cada parte a su asesor:</Texto></p>
                      <div className={s.marcas}>
                        {pago.marcas.map((m) => (
                          <Boton
                            key={m.id}
                            accion="whatsapp"
                            variante={enviadas.includes(m.id) ? 'fantasma' : 'contorno'}
                            icono={<MessageCircle aria-hidden="true" />}
                            cargando={ocupado === `marca-${m.id}`}
                            onClick={async () => { setOcupado(`marca-${m.id}`); try { await pago.onWhatsApp?.(m.id); setEnviadas((x) => [...x, m.id]); } catch (err) { setError(err?.message || 'No pudimos crear tu pedido.'); } finally { setOcupado(null); } }}
                          >
                            {`${enviadas.includes(m.id) ? 'Enviado a' : 'Enviar a'} ${m.nombre} (${m.cantidad})`}
                          </Boton>
                        ))}
                      </div>
                      <Boton bloque disabled={!enviadas.length} onClick={() => { setPedido((p) => ({ ...p, metodo: 'marcas' })); setPaso(2); }}><Texto>Listo, ya envié mis pedidos</Texto></Boton>
                    </>
                  ) : (
                    <Boton accion="whatsapp" bloque variante="secundario" tamano="lg" icono={<MessageCircle aria-hidden="true" />} cargando={ocupado === 'whatsapp'} onClick={() => pagar('whatsapp', pago.onWhatsApp)}>
                      <Texto>{ocupado === 'whatsapp' ? 'Creando tu pedido…' : 'Continuar por WhatsApp'}</Texto>
                    </Boton>
                  )}
                </MetodoPago>

                <p className={s.separador}><span><Texto>o</Texto></span></p>

                {fuera ? (
                  <>
                    <Aviso tipo="info" compacto icono={<Globe2 aria-hidden="true" />}>Envíos internacionales: la entrega demora de 7 a 30 días hábiles.</Aviso>
                    <MetodoPago icono={<Globe2 aria-hidden="true" />} titulo="PayPal" texto="Con tu cuenta de PayPal o con tarjeta, en dólares.">
                      <PagoPaypal montoUsd={usd || 0} equivalente={local ? `≈ ${local}` : `≈ ${soles(cuentas.total)}`} botones={pago.botonesPaypal} procesando={pago.paypal?.procesando} error={pago.paypal?.error} onPagar={() => pagar('paypal', pago.onPaypal, usd)} />
                    </MetodoPago>
                  </>
                ) : (
                  <MetodoPago icono={<CreditCard aria-hidden="true" />} titulo="Tarjeta de crédito o débito" texto="Visa, Mastercard, American Express o Diners. Tu pedido queda confirmado al instante.">
                    {fallo && (
                      <Aviso tipo="aviso" compacto titulo="No se completó el pago con tarjeta">Puedes intentarlo otra vez o pagar con Yape, Plin o transferencia por WhatsApp.</Aviso>
                    )}
                    {pago.botonTarjeta || (
                      <PagoTarjeta
                        monto={cuentas.total}
                        onPagar={() => { setError(''); return pagar('tarjeta', pago.onTarjeta, cuentas.total, { guardar: guardarTarjeta }); }}
                        tarjetas={pago.tarjetas}
                        onPagarGuardada={pago.onTarjetaGuardada && ((id) => { setError(''); return pagar('tarjeta', pago.onTarjetaGuardada, id, cuentas.total); })}
                        guardar={guardarTarjeta}
                        onGuardar={pago.onGuardarTarjeta ? setGuardarTarjeta : undefined}
                      />
                    )}
                  </MetodoPago>
                )}

                {error && <Aviso tipo="error" compacto>{error}</Aviso>}
                <p className={s.pie}><Texto>{pago.onDeposito ? 'Si eliges depósito, el pedido queda pendiente hasta que Lumi confirme el pago.' : 'Tu pedido se registra solo cuando el pago se aprueba o cuando lo envías por WhatsApp.'}</Texto></p>
              </div>
            )}
          </div>
        </div>
      </div>

    </BloqueSeccion>
  );
}
