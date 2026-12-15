# Firma local de T3 Bots en macOS

El empaquetador local lee de `~/.t3-bots-dev/signing-identity` la huella SHA-1 de una identidad de firma válida en el llavero. Selecciona la identidad personal de desarrollo en `security find-identity -v -p codesigning` y guarda solo los 40 caracteres hexadecimales en ese archivo con permisos 600. La clave privada permanece en el llavero. Esta firma sirve para uso local. Para distribuir la aplicación hay que seguir el proceso de firma y notarización de producción.

El script conserva el nombre de producto y el identificador de la app. Si falta la identidad o la candidata no cumple el requisito de firma de la versión instalada, el proceso se detiene antes del intercambio. El instalador comprueba también la integridad de cada paquete mediante su propio CDHash.

La transición desde una firma ad hoc puede requerir una nueva autorización del llavero. [Electron](https://www.electronjs.org/docs/latest/api/safe-storage) y [Apple](https://developer.apple.com/library/archive/technotes/tn2206/_index.html) explican cómo se identifica una aplicación entre versiones. Al renovar el certificado comprueba la identidad y el requisito de firma antes de empaquetar. Conserva las entradas de almacenamiento seguro y sus controles de acceso.
