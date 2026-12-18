$env:PYTHONIOENCODING='utf-8'; $env:PYTHONDONTWRITEBYTECODE='1'
& 'D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\python.exe' -m unittest discover -s tests -p "test_*.py"
exit $LASTEXITCODE
