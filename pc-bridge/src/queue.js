export function createQueue() {
  let tail = Promise.resolve();
  let length = 0;

  return {
    get length() { return length; },
    enqueue(job) {
      length++;
      const result = tail.then(job).finally(() => { length--; });
      tail = result.catch(() => {});
      return result;
    },
  };
}
