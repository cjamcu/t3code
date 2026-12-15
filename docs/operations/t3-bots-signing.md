# Firma estable de T3 Bots para futuras actualizaciones en macOS

Propuesta para el siguiente empaquetado. No cambia la app instalada, el instalador, las credenciales ni el llavero.

## Aviso «T3 Bots Safe Storage»

El empaquetador local usa una firma ad hoc (`codesign --sign -`). El hash del código cambia en cada compilación. [Electron documenta](https://www.electronjs.org/docs/latest/api/safe-storage) que macOS puede volver a pedir acceso al llavero si la firma deja de identificar la aplicación de forma consistente. Es una explicación plausible del aviso observado. No se ha inspeccionado la política del elemento en el llavero ni confirmado la causa en esta máquina.

## Opción para la próxima candidata

1. Si se dispone de una identidad autorizada **Developer ID Application**, mantener el mismo equipo firmante, el identificador `uk.cjam.t3bots` y el nombre de producto `T3 Bots` entre versiones. La disponibilidad de la identidad queda por verificar. Nunca guardar claves o contraseñas en el repositorio.
2. Firmar únicamente la nueva candidata tras terminar el empaquetado. Usar la [herramienta de firma de Electron](https://www.electronjs.org/docs/latest/tutorial/code-signing) para firmar componentes internos y luego el paquete, conservando los permisos necesarios. Si se solicita firma estable y falta la identidad, detener el proceso antes de generar el plan.
3. Verificar la firma con `codesign --verify --deep --strict`. Comparar el equipo y el requisito designado de dos candidatas sucesivas con `codesign -dv --verbose=4` y `codesign -dr -`. [Apple explica cómo el llavero usa ese requisito](https://developer.apple.com/library/archive/technotes/tn2206/_index.html). Mantener el control de integridad del instalador con el CDHash específico de cada paquete firmado. La identidad estable admite hashes distintos.
4. La transición desde la firma ad hoc puede pedir autorización otra vez. Comprobar dos actualizaciones consecutivas en un perfil de macOS de prueba con un secreto ficticio, solo con autorización para esa prueba. No borrar entradas, ampliar listas de acceso ni desactivar el almacenamiento seguro para evitar el aviso.
