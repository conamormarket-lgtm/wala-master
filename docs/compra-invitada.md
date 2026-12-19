# Compra y seguimiento sin cuenta

La tienda web acepta compras con una identidad temporal de Firebase Auth en memoria. El cliente no tiene que crear un perfil. La dirección y los datos de entrega pueden ser de otra persona. El campo de correo identifica al comprador.

## Recorrido

1. Al preparar el pago, el servidor entrega una clave aleatoria al navegador. Solo guarda la huella en `checkout_payment_intents`.
2. Tras crear el pedido por WhatsApp, depósito de Lumi o pago confirmado, la pantalla permite copiar o descargar el número y la clave. En esa pestaña se recuerda la última compra durante dos horas. El botón de cierre borra la copia. La clave descargada sigue funcionando.
3. En `/seguimiento` el número y la clave permiten leer únicamente el estado del pedido. La consulta usa la función `consultarPedidoInvitado`. Las rutas `/pedidos` y `/cuenta/pedidos` llevan allí a quien no ha iniciado sesión.
4. Si el cliente abre una cuenta, Firebase Auth verifica el correo. La sesión renueva el token al volver a la pestaña. `misPedidosSecure` busca las compras del correo verificado y conserva la asociación en `guest.linkedUid` de cada intención. El proceso se repite al consultar la lista, sin exigir DNI. Cada asociación conserva su primer titular aunque después cambie el correo.
5. El seguimiento continúa con el código web cuando el ERP aprueba el pedido y asigna otro número. Las intenciones sin pedido y los pagos pendientes de materialización quedan fuera. Una solicitud por WhatsApp solo acredita que existe el pedido.

## Publicación

Publicar primero las funciones del servidor y luego la tienda. El checkout de invitados de esta versión necesita recibir la clave de la versión nueva de `prepareCheckoutPayment`. Mantener habilitados el acceso anónimo y la verificación por correo de Firebase Auth en el dominio de la tienda.

Las funciones principales son `prepareCheckoutPayment`, `crearSolicitudWhatsappSecure`, `consultarPedidoInvitado`, `misPedidosSecure`, `vincularPedidoSecure`, `ensureAccountFromOrder` y `eliminarCuentaSecure`. Las funciones de pago que comparten la creación de pedidos y la lectura de intenciones son `processCulqiPayment`, `culqiWebhook`, `createPaypalOrderSecure` y `capturePaypalOrderSecure`.

La colección de intenciones ya está restringida al servidor. No se modifican las reglas compartidas de Firestore. El ERP identifica al personal con sesiones anónimas y conserva permisos amplios sobre `pedidos` y `pedidos_web`. La protección del endpoint de seguimiento no corrige esa limitación del ERP. Mantener toda clave y huella fuera de ambas colecciones y de las herramientas de analítica.

## Correo de seguimiento opcional

La verificación de cuentas usa Firebase Auth y funciona independientemente de este envío. Para enviar recibos de invitado y recuperar el acceso sin registrarse, configurar un remitente verificado de [Resend](https://resend.com/docs/api-reference/emails/send-email).

- Guardar `RESEND_API_KEY` como secreto de Functions. No incluirla en el cliente.
- Configurar `GUEST_MAIL_FROM` y `PUBLIC_SITE_URL` en el entorno de las funciones antes de analizar y publicar las exportaciones. Con remitente configurado se habilita `confirmarPedidoInvitado` y se vincula el secreto a las funciones de correo.
- Publicar `confirmarPedidoInvitado` y `solicitarCodigoPedido`. Activar `VITE_GUEST_MAIL_ENABLED=true` en la compilación web cuando el servicio esté listo.
- El correo de confirmación lleva una clave propia para que la clave mostrada en el navegador siga siendo privada. El enlace no contiene credenciales. La recuperación emite un código de una sola consulta con validez de diez minutos y cinco intentos. Los errores de entrega no afectan al pago.

Sin proveedor, el cliente puede copiar o descargar los datos, consultarlos sin cuenta o recuperarlos mediante una cuenta con el mismo correo verificado. Las compras anteriores conservan los mecanismos de acceso existentes. No se generan claves retroactivas.

## Prueba local

Ejecutar con un emulador de Firestore local, sin credenciales del ERP. El puerto debe coincidir con el de la instancia de prueba.

```powershell
$env:GCLOUD_PROJECT = 'demo-wala'
$env:FIRESTORE_EMULATOR_HOST = '127.0.0.1:18086'
node --experimental-vm-modules --test functions/test/guestOrders.test.js scripts/test/checkoutGuest.test.mjs scripts/test/checkoutGuestSession.test.mjs
```

La integración utiliza pedidos ficticios, simula la escritura final del cobro y sustituye el envío de correo. No se solicita un cargo real.
