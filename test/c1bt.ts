function main() {
    let i: number;
    console.time("c1bt");
    for (i = 0; i < 1000000000; i++) { }
    console.timeEnd("c1bt");
    console.log(i);
}