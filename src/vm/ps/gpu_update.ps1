[void](Stop-SosVM $VMName)
Copy-SosGpuDrivers $VMName $GpuId $Backup $OldVersion
# a VM fica desligada: o PC pode precisar reiniciar depois de um driver novo, e ligar a VM e o teste
'A VM ficou desligada. Ligue quando quiser: se o PC travar, ao voltar o Piece Helper desfaz.'
@{ guest = $script:GuestBuild; backup = [bool]$script:SosBackup } | ConvertTo-Json | Set-Content -Path $ResultFile -Encoding UTF8
