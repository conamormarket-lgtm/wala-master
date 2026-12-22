/*
 * Los textos legales de la tienda como datos (PaginaLegal): los lee la página
 * y la demo de componentes. Copiados tal cual de las páginas de antes
 * (2026-10-15). Cada sección es { id, titulo, parrafos, lista: [{ etiqueta,
 * texto }], destacado, contacto }; el número lo pone la página y el contacto
 * sale de config/empresa. Un cambio legal se hace aquí y cambia la fecha.
 */

import { empresa } from '../empresa';

export const PRIVACIDAD = {
  titulo: 'Política de Privacidad',
  actualizado: '22 de diciembre de 2026',
  secciones: [
    {
      id: 'introduccion',
      titulo: 'Introducción',
      parrafos: [
        `${empresa.razonSocial}, con RUC ${empresa.ruc} y domicilio en ${empresa.domicilioFiscal}, es responsable del tratamiento de sus datos personales en Walá. Esta política explica cómo usamos y protegemos su información en la web, la aplicación móvil y nuestros canales de atención y venta.`,
        'Cuando necesitemos su consentimiento, le explicaremos para qué usaremos sus datos y le pediremos que decida libremente.',
      ],
      destacado: 'Actualización sobre promociones por correo. Puede comprar sin suscribirse. La sección 4 explica cómo dar su permiso o retirarlo.',
    },
    {
      id: 'informacion',
      titulo: 'Información que Recopilamos',
      parrafos: ['Para brindar un servicio de comercio electrónico y personalización de productos funcional, recopilamos los siguientes tipos de información:'],
      lista: [
        { etiqueta: 'Datos de Identificación y Contacto', texto: 'Nombre, apellidos, dirección de correo electrónico y número de teléfono que usted facilita al registrarse, hacer un pedido o comunicarse con nuestro equipo. El registro puede realizarse mediante un formulario o un proveedor de autenticación como Google.' },
        { etiqueta: 'Datos de Facturación y Envío', texto: 'Direcciones de entrega y datos fiscales necesarios para el procesamiento de sus pedidos.' },
        { etiqueta: 'Datos de Contenido y Personalización', texto: 'Imágenes subidas, diseños personalizados y configuraciones elegidas en nuestro editor para crear sus pedidos especiales.' },
        { etiqueta: 'Datos del Dispositivo y Uso (Permisos)', texto: 'Audio/Micrófono: Si elige utilizar la función de búsqueda por voz dentro de la aplicación, requeriremos acceso temporal a su micrófono. El audio no se graba ni se almacena de forma permanente, solo se utiliza en tiempo real para procesar su búsqueda.' },
      ],
    },
    {
      id: 'uso',
      titulo: 'Uso de la Información',
      parrafos: ['Utilizamos su información personal estrictamente para los siguientes propósitos:'],
      lista: [
        { texto: 'Gestionar su cuenta, procesar sus compras, pagos y entregar sus productos personalizados.' },
        { texto: 'Brindar soporte técnico y atención al cliente.' },
        { texto: 'Gestionar el acceso a nuestro sistema de recompensas ("Monedas") y sistema de Referidos ("Mis Referidos").' },
        { texto: 'Enviar notificaciones transaccionales sobre el estado de su pedido o avisos importantes de la aplicación.' },
        { texto: 'Enviar promociones por correo electrónico cuando usted lo autorice y gestionar sus preferencias de suscripción.' },
        { texto: 'Garantizar la seguridad de la plataforma y prevenir actividades fraudulentas.' },
      ],
    },
    {
      id: 'email-marketing',
      titulo: 'Promociones por correo electrónico',
      parrafos: [
        'Solo le enviaremos novedades, catálogos y ofertas de Walá si usted nos contacta por iniciativa propia y autoriza expresamente estos envíos antes de recibirlos. La suscripción es opcional. Puede comprar y recibir atención en las mismas condiciones si decide no suscribirse.',
        'Crear una cuenta, usar la tienda, aceptar esta política o facilitar un correo para un pedido no autoriza el envío de promociones. Esto también se aplica a sus compras anteriores. Los avisos necesarios para gestionar sus pedidos se envían por separado.',
      ],
      lista: [
        { texto: 'Al atenderle, nuestro equipo puede consultar el correo que usted indicó como comprador y pedirle que lo confirme. En nuestro registro de suscripciones de Kenta guardamos la dirección, el estado del permiso, la fecha y el origen del cambio. Si autoriza los envíos por chat, guardamos una referencia a su respuesta y al asesor que la registró.' },
        { texto: 'Para gestionar las entregas registramos los correos rechazados y las quejas por spam. Estos avisos permiten suspender nuevos envíos a la dirección afectada.' },
        { texto: 'Actualmente Kenta no mide quién abre estos correos, hace clic en sus enlaces o compra a partir de ellos. Si incorporamos esa medición, le informaremos antes de activarla y le pediremos la autorización que corresponda.' },
      ],
      destacado: `Puede retirar su permiso en cualquier momento, gratis y sin iniciar sesión. Use «Darme de baja» en el correo y confirme su decisión, o solicítelo por WhatsApp a nuestro equipo o escriba a ${empresa.email}. La baja tiene efecto inmediato para las promociones de Walá a esa dirección. Para volver a suscribirse deberá dar una nueva autorización.`,
    },
    {
      id: 'comparticion',
      titulo: 'Compartición de la Información',
      parrafos: ['No vendemos, alquilamos ni comercializamos sus datos personales. Solo compartimos información con terceros de confianza que son estrictamente esenciales para el funcionamiento del servicio:'],
      lista: [
        { etiqueta: 'Proveedores de Servicios Cloud', texto: 'Utilizamos Google Cloud y Firebase (Google) para alojar nuestra base de datos, imágenes de manera segura y gestionar la autenticación.' },
        { texto: 'Usamos Amazon Web Services (Amazon SES) para enviar los correos. La dirección del destinatario y el contenido del mensaje se procesan en Estados Unidos, en la región de Virginia del Norte. En esa misma región, los servicios de notificaciones y colas de Amazon transmiten a Kenta los avisos de rechazo y las quejas.' },
        { etiqueta: 'Pasarelas de Pago', texto: 'Proveedores financieros autorizados encargados de procesar pagos de forma encriptada. (WALÁ no almacena números de tarjetas de crédito).' },
        { etiqueta: 'Logística', texto: 'Empresas de transporte para poder entregar su producto físico en la dirección indicada.' },
      ],
    },
    {
      id: 'retencion',
      titulo: 'Retención y Eliminación de Datos',
      parrafos: [
        `Puede solicitar acceso a sus datos, su rectificación o cancelación, u oponerse a su uso. Escriba a ${empresa.email} o comuníquese por WhatsApp mediante la sección de contacto.`,
        'Usamos el correo para promociones mientras su autorización esté vigente. Tras una baja, conservamos el registro de exclusión mientras sea necesario para evitar nuevos envíos. Conservamos la constancia del permiso y de su retiro durante el plazo necesario para atender reclamos o acreditar su decisión. Estos registros no habilitan nuevas promociones.',
        'Puede eliminar su cuenta en cualquier momento desde la aplicación o la web, en Mi cuenta › Ajustes › Borrar mi cuenta. Los pasos, qué se borra y qué se conserva están en wala.pe/eliminar-cuenta. Si no puede iniciar sesión, también puede solicitarlo enviándonos un correo a nuestro equipo de soporte desde el correo de su cuenta.',
        'Al eliminar su cuenta se borran su perfil, sus direcciones, sus diseños guardados y archivos subidos, sus publicaciones y opiniones, sus monedas y cupones, sus tarjetas guardadas y su acceso. Además de los registros de autorización y exclusión indicados, conservamos los pedidos, comprobantes, registros de pago y reclamos del Libro de Reclamaciones durante el plazo legal aplicable.',
        'Si tiene un pedido en curso, un saldo pendiente o una suscripción activa a un sorteo, deberá resolverlo antes de eliminar su cuenta.',
      ],
    },
    {
      id: 'menores',
      titulo: 'Privacidad de Menores',
      parrafos: ['Nuestra aplicación y servicio no están dirigidos a niños menores de 13 años. No recopilamos conscientemente información personal de menores. Si descubrimos que un menor nos ha proporcionado información personal, procederemos a eliminarla inmediatamente de nuestros servidores.'],
    },
    {
      id: 'cambios',
      titulo: 'Cambios en la Política de Privacidad',
      parrafos: ['Nos reservamos el derecho de actualizar esta política en cualquier momento para reflejar cambios en nuestras prácticas o exigencias legales. Le notificaremos sobre cambios significativos a través de un aviso destacado en nuestra aplicación o web antes de que el cambio entre en vigencia.'],
    },
    {
      id: 'contacto',
      titulo: 'Contacto',
      parrafos: ['Si tiene alguna pregunta, inquietud o solicitud relacionada con esta Política de Privacidad o sus datos, no dude en contactarnos:'],
      // Los datos de contacto tal cual estaban (el correo, de config/empresa).
      contacto: {
        equipo: 'Equipo de Soporte WALÁ',
        lineas: [
          `Correo electrónico: ${empresa.email}`,
          'Atención continua a través de nuestra App / Portal Web (Sección WhatsApp).',
        ],
      },
    },
  ],
};
