// Stands in for the dsh host in supervisor tests: prints a line and stays alive.
console.log(`fake host up pid=${process.pid}`)
setInterval(() => {}, 1000)
