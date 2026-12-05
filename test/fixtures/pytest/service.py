from repo import fetch


async def calculate(number):
    answer = fetch(number)
    return answer
